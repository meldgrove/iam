import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { ROLE_RANK } from "@iam/shared/labels";
import { protectedSuperadmin } from "../auth/policy";
import { AppError } from "../core/errors";
import { people, users, type Person, type User } from "../db/schema";
import { q } from "../db/tx";

/**
 * Rank: whether a person has a higher role in this app than the app user who
 * wants to change something for them.
 */

/**
 * Active app users with the person's work email that are linked to nobody.
 * The link is optional (the first superadmin starts without one), so such a
 * user is most likely the person's.
 */
export async function unlinkedAppUsers(personId: number): Promise<User[]> {
  return q()
    .select()
    .from(users)
    .where(
      and(
        isNull(users.personId),
        eq(users.isActive, true),
        sql`lower(${users.email}) = (select lower(${people.workEmail}) from ${people} where ${people.id} = ${personId})`,
      ),
    )
    .orderBy(asc(users.id));
}

/** The person's app user, linked or with their work email, when it has a higher role than the actor. */
export async function higherRoleAppUser(
  person: Pick<Person, "id">,
  actor: Pick<User, "role">,
): Promise<User | null> {
  const linked = await q().select().from(users).where(eq(users.personId, person.id)).limit(1);
  const theirs = [...linked, ...(await unlinkedAppUsers(person.id))];
  if (actor.role !== "superadmin") {
    for (const user of theirs) if (await protectedSuperadmin(user)) return { ...user, role: "superadmin" };
  }
  return (
    theirs.find((user) => user.isActive && (ROLE_RANK[user.role] ?? 0) > (ROLE_RANK[actor.role] ?? 0)) ?? null
  );
}

/**
 * Refuses to decide about a superadmin's jobs or tasks for anyone else. The
 * caller holds the person's lock.
 */
export async function refuseSuperadmins(
  personId: number,
  actor: Pick<User, "role">,
  what: "jobs" | "tasks",
): Promise<void> {
  if ((await higherRoleAppUser({ id: personId }, actor))?.role === "superadmin")
    throw new AppError(403, "forbidden", `Only superadmins can manage a superadmin's ${what}.`);
}
