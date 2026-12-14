import { and, asc, eq, isNotNull } from "drizzle-orm";
import type { Session } from "oidc-provider";
import { z } from "zod";
import { config } from "../config";
import { nativeCredentials, nativeIdentities, users } from "../db/schema";
import { atomic, q } from "../db/tx";
import { record } from "../engine/audit";
import { digest, nativeAccount, type NativeAccount } from "./directory";
import { authenticate, beginAuthentication, creationOptions, lockActive } from "./passkeys";
import { revisions } from "./store";

const name = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u);
const key = z.string().regex(/^[a-f0-9]{64}$/);
const accountChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("name"), name: name(200) }),
  z.strictObject({ action: z.literal("add") }),
  z.strictObject({ action: z.literal("rename"), key, label: name(80) }),
  z.strictObject({ action: z.literal("remove"), key }),
]);
const assertion = z.object({
  id: z.string().min(1),
  rawId: z.string().min(1),
  type: z.literal("public-key"),
  clientExtensionResults: z.looseObject({}),
  response: z.object({
    clientDataJSON: z.string(),
    authenticatorData: z.string(),
    signature: z.string(),
    userHandle: z.string().optional(),
  }),
});
type Change = z.infer<typeof accountChange>;
type Owner = Pick<NativeAccount, "sub" | "revision">;

async function passkeys(sub: string) {
  const { id, label, createdAt, lastUsedAt } = nativeCredentials;
  return q()
    .select({ id, label, createdAt, lastUsedAt })
    .from(nativeCredentials)
    .where(eq(nativeCredentials.sub, sub))
    .orderBy(asc(createdAt), asc(id));
}

// The provider has already checked the signed browser cookie and the session's
// identity revision in Store.read. Someone using only a client app needs no IAM role.
export async function accountSettings(session: Session) {
  const sub = session.accountId;
  if (!sub || session.past(43200)) return null;
  const account = await nativeAccount(sub);
  if (!account || account.revision !== revisions.getStore()?.get(sub)) return null;
  return { account, binding: digest(session.jti), keys: await passkeys(sub) };
}
export type AccountSettings = NonNullable<Awaited<ReturnType<typeof accountSettings>>>;

function parseChange(settings: AccountSettings, body: unknown) {
  const { change } = z.object({ binding: z.literal(settings.binding), change: accountChange }).parse(body);
  // A tab or proof from a different session or operation cannot authorize this change.
  const path = "/account/" + digest(JSON.stringify([settings.binding, change]));
  return { change, path };
}

export async function beginChange(settings: AccountSettings, body: unknown) {
  const { change, path } = parseChange(settings, body);
  if ("key" in change && !settings.keys.some(({ id }) => digest(id) === change.key))
    throw new Error("Passkey unavailable");
  const keys = settings.keys.filter(({ id }) => change.action !== "remove" || digest(id) !== change.key);
  if (!keys.length) throw new Error("Another passkey is required");
  return beginAuthentication(
    path,
    keys.map(({ id }) => ({ id })),
  );
}

export async function finishChange(settings: AccountSettings, token: string, body: unknown) {
  const { change, path } = parseChange(settings, body);
  const { credential } = z.object({ credential: assertion }).parse(body);
  const account = await authenticate(path, token, credential, settings.account);
  if (change.action === "add") return creationOptions(account, credential.id);
  await saveChange(account, change, credential.id);
}

export async function saveChange(
  owner: Owner,
  change: Exclude<Change, { action: "add" }>,
  verifiedId: string,
) {
  await atomic(async () => {
    const { sub } = owner;
    // Keep recovery's lock order (app user, identity, credentials).
    if (change.action === "name")
      await q().select({ id: users.id }).from(users).where(eq(users.oidcSubject, sub)).for("update");
    const account = await lockActive(sub);
    if (account.revision !== owner.revision) throw new Error("Account changed");
    const keys = await passkeys(sub);
    if (!keys.some(({ id }) => id === verifiedId)) throw new Error("Passkey removed");
    const audit = { actorLabel: "Account settings", target: { type: "identity", id: sub } };
    if (change.action === "name") {
      // An independent superadmin's name lives on the app user. Managed people
      // can choose a sign-in name without changing HR or provisioning records.
      await q()
        .update(nativeIdentities)
        .set({ displayName: change.name })
        .where(and(eq(nativeIdentities.sub, sub), isNotNull(nativeIdentities.personId)));
      if (await nativeAccount(sub, config().OIDC_CLIENT_ID))
        await q().update(users).set({ displayName: change.name }).where(eq(users.oidcSubject, sub));
      await record("native.name_changed", "Changed the sign-in display name", audit);
      return;
    }
    const target = keys.find(({ id }) => digest(id) === change.key);
    if (!target) throw new Error("Passkey unavailable");
    const match = and(eq(nativeCredentials.sub, sub), eq(nativeCredentials.id, target.id));
    if (change.action === "rename") {
      await q().update(nativeCredentials).set({ label: change.label }).where(match);
      await record("native.passkey_renamed", "Renamed a passkey", audit);
    } else {
      // The verified key must survive the removal, even with simultaneous requests.
      if (target.id === verifiedId) throw new Error("Verify a different passkey");
      await q().delete(nativeCredentials).where(match);
      await record("native.passkey_removed", "Removed a passkey", audit);
    }
  });
}
