import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray, or } from "drizzle-orm";
import type { Enrollment } from "@iam/shared/api/native";
import { nativeCredentials, nativeIdentities, people, sessions, users, type User } from "../db/schema";
import { atomic, q } from "../db/tx";
import { isOperator, record, type Actor, type AuditActor } from "../engine/audit";
import { conflict, forbidden, notFound } from "../http/errors";
import { digest, nativeAccount } from "./directory";

type Identity = typeof nativeIdentities.$inferSelect;
export function isPrivileged(user: Pick<User, "role">) {
  return user.role === "admin" || user.role === "superadmin";
}

function checkActor(actor: Actor, privileged: boolean, sub: string, personId: number | null) {
  if (isOperator(actor)) return;
  if (actor.oidcSubject === sub || (personId !== null && actor.personId === personId))
    throw forbidden("Ask another administrator to verify this account.");
  if (actor.role !== "superadmin" && (privileged || actor.role !== "admin"))
    throw forbidden("A different superadmin must verify this account.");
}

async function clearAccess(identity: Identity) {
  await q().delete(nativeCredentials).where(eq(nativeCredentials.sub, identity.sub));
  await q()
    .delete(sessions)
    .where(
      inArray(
        sessions.userId,
        q().select({ id: users.id }).from(users).where(eq(users.oidcSubject, identity.sub)),
      ),
    );
}

/** Always replace the revision, even if an earlier code went unused. This
 * invalidates signed-in browsers and unfinished registration challenges. */
async function issue(
  identity: Identity,
  actor: Actor,
  action: "bootstrap" | "enroll" | "recover",
  privileged: boolean,
): Promise<Enrollment> {
  const { sub, personId } = identity;
  checkActor(actor, privileged, sub, personId);
  const code = randomBytes(24).toString("base64url");
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  await q()
    .update(nativeIdentities)
    .set({
      codeHash: digest(code),
      codeExpiresAt: expiresAt,
      enabled: true,
      privileged,
      revision: randomUUID(),
    })
    .where(eq(nativeIdentities.sub, sub));
  await clearAccess(identity);
  if (!(await nativeAccount(sub))) throw conflict("Only active people with a work email can enroll.");
  await record("native." + action, "Issued a single-use passkey enrollment code", {
    actor,
    personId,
    target: { type: "native_identity", id: sub },
    details: { privileged, expiresAt: expiresAt.toISOString() },
  });
  return { sub, code, expiresAt: expiresAt.toISOString() };
}

/** Caller has locked the person (or bootstrap user) in this transaction. */
export async function approveIdentity(
  owner: { personId: number } | { bootstrapUserId: number },
  actor: Actor,
  privileged: boolean,
  sub = randomUUID(),
) {
  const [identity] = await q()
    .insert(nativeIdentities)
    .values({ sub, ...owner })
    .returning();
  return issue(identity!, actor, "personId" in owner ? "enroll" : "bootstrap", privileged);
}

async function activePerson(personId: number) {
  const [person] = await q().select().from(people).where(eq(people.id, personId)).for("update");
  if (!person) throw notFound();
  if (person.status !== "active" || !person.workEmail)
    throw conflict("Choose an active person with a work email.");
}

export function enrollPerson(personId: number, actor: User, protect: boolean) {
  return atomic(async () => {
    await activePerson(personId);
    const [existing] = await q()
      .select()
      .from(nativeIdentities)
      .where(eq(nativeIdentities.personId, personId));
    if (existing) throw conflict("This person already has an identity. Use recovery instead.");
    const [user] = await q().select().from(users).where(eq(users.personId, personId)).for("update");
    return approveIdentity({ personId }, actor, protect || (!!user && isPrivileged(user)));
  });
}

async function revoke(identity: Identity, actor: AuditActor) {
  const { sub, personId } = identity;
  await q()
    .update(nativeIdentities)
    .set({
      enabled: false,
      revision: randomUUID(),
      codeHash: null,
      codeExpiresAt: null,
    })
    .where(eq(nativeIdentities.sub, sub));
  await clearAccess(identity);
  await record("native.revoke", "Revoked passkeys, codes and sessions", {
    actor,
    personId,
    target: { type: "native_identity", id: sub },
  });
}

export function changeIdentity(sub: string, actor: Actor, action: "recover" | "revoke", protect = false) {
  return atomic(async () => {
    const [owner] = await q().select().from(nativeIdentities).where(eq(nativeIdentities.sub, sub));
    if (!owner) throw notFound();
    if (owner.personId !== null && action === "recover") await activePerson(owner.personId);
    const staff = await q()
      .select()
      .from(users)
      .where(
        or(
          eq(users.oidcSubject, sub),
          owner.personId !== null ? eq(users.personId, owner.personId) : eq(users.id, owner.bootstrapUserId!),
        ),
      )
      .for("update");
    const [identity] = await q()
      .select()
      .from(nativeIdentities)
      .where(eq(nativeIdentities.sub, sub))
      .for("update");
    if (!identity) throw notFound();
    const privileged = protect || identity.privileged || staff.some(isPrivileged);
    checkActor(actor, privileged, sub, identity.personId);
    if (!isOperator(actor) && staff.some((user) => user.id === actor.id)) throw forbidden();
    if (action === "recover") return issue(identity, actor, action, privileged);
    await revoke(identity, actor);
    return null;
  });
}

/** Lock order follows lifecycle.ts. Revocation survives a later return. */
export async function revokeForOffboarding(personId: number, actor: AuditActor) {
  const [identity] = await q()
    .select()
    .from(nativeIdentities)
    .where(and(eq(nativeIdentities.personId, personId), eq(nativeIdentities.enabled, true)))
    .for("update");
  if (identity) await revoke(identity, actor);
}
