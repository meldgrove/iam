import { eq } from "drizzle-orm";
import { people, type Person } from "../db/schema";
import { q } from "../db/tx";

/** What a person's record says beyond its columns. */

export function fullName(person: Pick<Person, "firstName" | "lastName">): string {
  return `${person.firstName} ${person.lastName}`.trim();
}

/** Login name in connected apps: the username, or the part of the work email before @. */
export function loginName(person: Pick<Person, "username" | "workEmail">): string {
  if (person.username) return person.username;
  if (person.workEmail) return person.workEmail.split("@", 1)[0]!.toLowerCase();
  return "";
}

/** Whether the person's status allows access (desired access is empty otherwise). */
export function hasAccess(person: Pick<Person, "status">): boolean {
  return person.status === "onboarding" || person.status === "active";
}

/**
 * Locks a person for a change (NO KEY UPDATE): changes to one person take
 * turns, but never hold up a foreign-key check, such as an account
 * comparison linking an account to the person while it holds the
 * connection's accounts.
 */
export async function lockPerson(personId: number): Promise<Person> {
  const [person] = await q().select().from(people).where(eq(people.id, personId)).for("no key update");
  if (!person) throw new Error(`Person ${personId} does not exist`);
  return person;
}
