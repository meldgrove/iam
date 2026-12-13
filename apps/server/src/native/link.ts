import { and, eq, sql } from "drizzle-orm";
import { configured } from "../auth/policy";
import { activate } from "../auth/staff";
import { nativeIdentities, people, staffRevisions, users, type User } from "../db/schema";
import { atomic, q } from "../db/tx";
import { record } from "../engine/audit";
import { conflict, forbidden } from "../http/errors";
import { isPrivileged } from "./enrollment";

/** An additive review of one exact subject. Replacing a prior mapping
 * requires the operator's complete review, including historical owners. */
export function linkStaff(actor: User, sub: string, userId: number, role: User["role"]) {
  return atomic(async () => {
    if (actor.id === userId || actor.oidcSubject === sub) throw forbidden();
    await q().execute(sql`select pg_advisory_xact_lock(hashtext('iam.staff'))`);
    const [current] = await q()
      .select()
      .from(staffRevisions)
      .where(eq(staffRevisions.active, true))
      .for("update");
    if (!current || !configured(current.policy) || current.policy.mode !== "local")
      throw conflict("Check the reviewed staff mapping.");
    await q().execute(sql`lock table iam_user in exclusive mode`);
    const roster = await q().select().from(users);
    const user = roster.find((item) => item.id === userId);
    if (
      !user?.isActive ||
      user.role !== role ||
      !user.personId ||
      user.oidcSubject ||
      user.roleSource !== "local"
    )
      throw conflict("Select an active, unassigned local user and verify their role.");
    const [identity] = await q()
      .select({ privileged: nativeIdentities.privileged })
      .from(nativeIdentities)
      .innerJoin(people, eq(people.id, nativeIdentities.personId))
      .where(
        and(
          eq(nativeIdentities.sub, sub),
          eq(people.id, user.personId),
          eq(people.status, "active"),
          eq(nativeIdentities.enabled, true),
        ),
      )
      .for("update", { of: nativeIdentities });
    if (!identity || (isPrivileged(user) && !identity.privileged))
      throw conflict("Verify the same active person. Administrators need protected enrollment.");
    const history = await q()
      .select({ links: staffRevisions.links })
      .from(staffRevisions)
      .where(sql`${staffRevisions.policy}->>'issuer' = ${current.policy.issuer}`);
    if (history.some((row) => row.links.some((link) => link.subject === sub || link.userId === userId)))
      throw conflict("This account has a prior assignment. Ask the operator to review the mapping.");
    const roles = new Map(roster.map((item) => [item.id, item.role]));
    const links = current.links.map((link) => ({ ...link, role: roles.get(link.userId) ?? link.role }));
    await q().update(staffRevisions).set({ active: false, links }).where(eq(staffRevisions.id, current.id));
    const revision = await activate(current.policy, [...links, { userId, subject: sub, role }], current.id);
    await record("native.staff.linked", "Reviewed a native sign-in for an IAM user", {
      actor,
      personId: user.personId,
      target: { type: "user", id: userId },
      details: { sub, role, revision },
    });
    return { revision };
  });
}
