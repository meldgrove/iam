import { and, asc, eq, ne, or, sql, type SQL } from "drizzle-orm";
import { notFound } from "../core/errors";
import { accessProfiles, people, type Person } from "../db/schema";
import { q } from "../db/tx";

/**
 * A person's record: what it says beyond its columns, and the rules for its
 * values, whoever sets them: the person form (person-form.ts) or the people
 * import (sync.ts). The status belongs to workflows (lifecycle.ts, jobs.ts).
 */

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

export async function personOr404(id: number): Promise<Person> {
  const [person] = await q().select().from(people).where(eq(people.id, id));
  if (!person) throw notFound();
  return person;
}

// -- values ------------------------------------------------------------------------

/** What the person form and the people import set. */
export type PersonValues = Omit<
  typeof people.$inferInsert,
  "id" | "status" | "onboardingPaused" | "teamId" | "createdAt" | "updatedAt"
>;

/** The fields by their names in audit events. Two fields say where a person comes from. */
const FIELD_NAMES: Record<keyof PersonValues, string> = {
  firstName: "first_name",
  lastName: "last_name",
  workEmail: "work_email",
  personalEmail: "personal_email",
  username: "username",
  jobTitle: "job_title",
  personType: "person_type",
  managerId: "manager",
  accessProfileId: "access_profile",
  startDate: "start_date",
  endDate: "end_date",
  contractEndDate: "contract_end_date",
  terminationDate: "termination_date",
  lastDayAtWork: "last_day_at_work",
  department: "department",
  notes: "notes",
  sourceConnectionId: "source",
  sourceId: "source",
};

export const fieldName = (field: keyof PersonValues) => FIELD_NAMES[field];

/** Whether a person's work email is this one; case does not count. */
export const hasWorkEmail = (email: string) => sql`lower(${people.workEmail}) = lower(${email})`;

/** Whether someone else has the work email; `exceptId` is the person who would get it. */
export async function workEmailTaken(email: string, exceptId: number | null = null): Promise<boolean> {
  const taken = await q()
    .select({ id: people.id })
    .from(people)
    .where(and(hasWorkEmail(email), exceptId === null ? undefined : ne(people.id, exceptId)))
    .limit(1);
  return taken.length > 0;
}

/**
 * Who can be the manager of the person (null: a new one): everyone who is
 * not archived, but not themselves. They keep a manager archived since.
 */
export function canManage(personId: number | null): SQL {
  const current = ne(people.status, "archived");
  if (personId === null) return current;
  const theirs = sql`${people.id} = (select person.manager_id from "iam_person" as person where person.id = ${personId})`;
  return and(ne(people.id, personId), or(current, theirs))!;
}

/** The person with the work email, to be somebody's manager. */
export async function managerByEmail(email: string): Promise<Person | null> {
  const [manager] = await q()
    .select()
    .from(people)
    .where(and(hasWorkEmail(email), canManage(null)))
    .orderBy(asc(people.lastName), asc(people.firstName), asc(people.id))
    .limit(1);
  return manager ?? null;
}

/** The access profile that is the default for a person type, if any. */
export async function defaultProfileFor(personType: string): Promise<number | null> {
  const profiles = await q().select().from(accessProfiles).orderBy(asc(accessProfiles.name));
  return profiles.find((profile) => (profile.defaultFor ?? []).includes(personType))?.id ?? null;
}

/**
 * Saves new values of a person the caller locked (lockPerson) and checked.
 * Returns the person as saved and the fields that changed, for the caller's
 * audit event. Another start date or access profile lets the schedule start
 * an onboarding again that an approver cancelled.
 */
export async function changePerson(
  person: Person,
  values: Partial<PersonValues>,
): Promise<{ saved: Person; changed: (keyof PersonValues)[] }> {
  const changed = (Object.keys(values) as (keyof PersonValues)[]).filter(
    (field) => (person[field] ?? null) !== (values[field] ?? null),
  );
  if (changed.length === 0) return { saved: person, changed };
  const update: Partial<Person> = Object.fromEntries(changed.map((field) => [field, values[field]]));
  if (changed.includes("startDate") || changed.includes("accessProfileId")) update.onboardingPaused = false;
  const [saved] = await q().update(people).set(update).where(eq(people.id, person.id)).returning();
  return { saved: saved!, changed };
}
