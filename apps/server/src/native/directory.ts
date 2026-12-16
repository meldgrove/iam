import { createHash } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import { activePolicy } from "../auth/policy";
import { config } from "../config";
import { decrypt } from "../core/crypto";
import { nativeClients, nativeIdentities, people, personTeams, staffRevisions, users } from "../db/schema";
import { atomic, q } from "../db/tx";
import { fullName } from "../engine/people";

export type NativeClient = {
  id: string;
  secret: string;
  name: string;
  redirectUri: string;
  logoutUri: string;
  backchannelUri: string | null;
  scopes: string[];
};
export type NativeAccount = {
  protected: boolean;
  sub: string;
  name: string;
  email: string;
  revision: string;
  groups: string[];
};

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

async function registration(id: string) {
  const [row] = await q()
    .select()
    .from(nativeClients)
    .where(and(eq(nativeClients.id, id), eq(nativeClients.enabled, true)));
  return row;
}

/** For the login process only. The built-in IAM client comes from deployment settings. */
export async function nativeClient(id: string): Promise<NativeClient | null> {
  if (!config().IAM_NATIVE || id === config().OIDC_CLIENT_ID) return null;
  const row = await registration(id);
  if (!row) return null;
  const { name, redirectUri, logoutUri, backchannelUri, scopes } = row.registration;
  return { id, secret: decrypt(row.secret), name, redirectUri, logoutUri, backchannelUri, scopes };
}

async function staffAccount(sub: string) {
  const policy = await activePolicy();
  if (!policy || policy.policy.mode !== "local") return null;
  const [row] = await q()
    .select({ user: users, links: staffRevisions.links })
    .from(users)
    .innerJoin(staffRevisions, eq(staffRevisions.id, policy.id))
    .where(
      and(
        eq(users.oidcSubject, sub),
        eq(users.isActive, true),
        eq(users.roleSource, "local"),
        eq(staffRevisions.active, true),
      ),
    );
  if (!row?.links.some((link) => link.userId === row.user.id && link.subject === sub)) return null;
  return { user: row.user, revision: policy.id };
}

/** The identity and the right to sign in to a particular app are separate.
 * Resolve both from current assignments, including on silent renewals. */
export async function nativeAccount(sub: string, clientId?: string): Promise<NativeAccount | null> {
  const settings = config();
  if (!settings.IAM_NATIVE) return null;
  const [row] = await q()
    .select({ identity: nativeIdentities, person: people })
    .from(nativeIdentities)
    .leftJoin(people, eq(people.id, nativeIdentities.personId))
    .where(and(eq(nativeIdentities.sub, sub), eq(nativeIdentities.enabled, true)));
  if (!row) return null;
  const { identity, person } = row;
  const builtin = clientId === settings.OIDC_CLIENT_ID;
  const staff = builtin || identity.bootstrapUserId !== null ? await staffAccount(sub) : null;
  if (builtin && !staff) return null;
  if (staff && (staff.user.role === "admin" || staff.user.role === "superadmin") && !identity.privileged)
    return null;
  let name: string;
  let email: string;
  if (identity.bootstrapUserId !== null) {
    if (!staff || staff.user.id !== identity.bootstrapUserId || (clientId !== undefined && !builtin))
      return null;
    name = staff.user.displayName || staff.user.email;
    email = staff.user.email;
  } else {
    if (person?.status !== "active" || !person.workEmail || (staff && staff.user.personId !== person.id))
      return null;
    email = person.workEmail;
    name = identity.displayName ?? fullName(person);
  }
  const account: NativeAccount = {
    protected: identity.privileged,
    sub,
    name,
    email,
    revision: identity.revision,
    groups: [],
  };
  if (clientId === undefined) return account;
  const revision = (...parts: unknown[]) => digest(JSON.stringify([identity.revision, clientId, ...parts]));
  if (staff) return { ...account, revision: revision(staff.revision, staff.user.id, staff.user.role) };
  if (!person) return null;
  const client = await registration(clientId);
  if (!client) return null;
  const membership = await q().select().from(personTeams).where(eq(personTeams.personId, person.id));
  const matches = client.registration.rules.filter((rule) =>
    rule.source === "profile"
      ? person.accessProfileId === rule.id
      : membership.some((item) => item.teamId === rule.id),
  );
  if (!matches.length) return null;
  const sharesGroups = client.registration.scopes.includes("groups");
  const groups = sharesGroups ? [...new Set(matches.flatMap((rule) => rule.groups))].sort() : [];
  // A grant can predate a scope reduction. Never resolve a field for
  // a client that is no longer authorized to receive it.
  return {
    ...account,
    name: client.registration.scopes.includes("profile") ? name : "",
    email: client.registration.scopes.includes("email") ? email : "",
    groups,
    // A new revision signs the person out of the app everywhere and ends
    // their connections there. So it covers only their rights in the app:
    // not its name, nor which of the matching rules gave them these groups.
    revision: revision(sharesGroups, groups),
  };
}

/** A nested transaction retains the identity lock for the caller to bind
 * the WebAuthn challenge to this exact revision. */
export async function consumeEnrollment(code: string): Promise<string | null> {
  if (!config().IAM_NATIVE || !code) return null;
  return atomic(async () => {
    const [claimed] = await q()
      .update(nativeIdentities)
      .set({ codeHash: null, codeExpiresAt: null })
      .where(
        and(
          eq(nativeIdentities.codeHash, digest(code)),
          eq(nativeIdentities.enabled, true),
          gt(nativeIdentities.codeExpiresAt, sql`clock_timestamp()`),
        ),
      )
      .returning({ sub: nativeIdentities.sub });
    return claimed && (await nativeAccount(claimed.sub)) ? claimed.sub : null;
  });
}
