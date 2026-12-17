import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { z } from "zod";
import type { personInputSchema, personUpdateSchema } from "@iam/shared/api/iam";
import { AppError, conflict, validationError } from "../core/errors";
import { accessProfiles, people, teams, type Person, type User } from "../db/schema";
import { atomic, q } from "../db/tx";
import { isOperator, record, type Actor } from "./audit";
import { higherRoleAppUser } from "./lifecycle";
import {
  canManage,
  changePerson,
  defaultProfileFor,
  fieldName,
  fullName,
  hasAccess,
  lockPerson,
  personOr404,
  workEmailTaken,
  type PersonValues,
} from "./people";
import { refusedAssignment } from "./staff-groups";
import { addToTeam, setTeams, teamIdsOf } from "./teams";

/**
 * What people save about a person by hand: the person form (the page, `cli
 * people apply`, an approved identity request) and the suggested team. Every
 * save checks the values, then who may make the change: the operator may do
 * what a superadmin may.
 */

type Input = z.output<typeof personInputSchema>;

const INVALID_CHOICE = "Select a valid choice. That choice is not one of the available choices.";

/** What the form sets: the person's own values, and the teams they are in. */
const FORM_FIELDS = [
  "firstName",
  "lastName",
  "workEmail",
  "personalEmail",
  "username",
  "jobTitle",
  "personType",
  "managerId",
  "accessProfileId",
  "startDate",
  "endDate",
  "notes",
] as const;
type Values = Pick<Required<PersonValues>, (typeof FORM_FIELDS)[number]> & { teamIds: number[] };

/**
 * Validates the form beyond the schema: choices that exist, a unique work
 * email. `personId` is the person edited, null for a new one.
 */
async function clean(input: Input, personId: number | null): Promise<Values> {
  const errors: Record<string, string> = {};
  const workEmail = input.workEmail ? input.workEmail.toLowerCase() : null;
  if (workEmail && (await workEmailTaken(workEmail, personId)))
    errors.workEmail = "Person with this Work email already exists.";
  const teamIds = [...new Set(input.teamIds)];
  if (teamIds.length > 0) {
    const found = await q().select({ id: teams.id }).from(teams).where(inArray(teams.id, teamIds));
    if (found.length !== teamIds.length) errors.teamIds = INVALID_CHOICE;
  }
  if (input.accessProfileId !== null) {
    const found = await q()
      .select({ id: accessProfiles.id })
      .from(accessProfiles)
      .where(eq(accessProfiles.id, input.accessProfileId));
    if (found.length === 0) errors.accessProfileId = INVALID_CHOICE;
  }
  if (input.managerId !== null) {
    const found = await q()
      .select({ id: people.id })
      .from(people)
      .where(and(eq(people.id, input.managerId), canManage(personId)));
    if (found.length === 0) errors.managerId = INVALID_CHOICE;
  }
  if (Object.keys(errors).length > 0) throw validationError(errors);
  return {
    firstName: input.firstName,
    lastName: input.lastName,
    workEmail,
    personalEmail: input.personalEmail,
    username: input.username,
    jobTitle: input.jobTitle,
    personType: input.personType,
    teamIds,
    managerId: input.managerId,
    // Empty: the profile that is the default for the person type.
    accessProfileId: input.accessProfileId ?? (await defaultProfileFor(input.personType)),
    startDate: input.startDate,
    endDate: input.endDate,
    notes: input.notes,
  };
}

/** Only values the form replaces count. A workflow changing status leaves the form valid. */
export function editVersion(person: Person, teamIds: number[]): string {
  const fields = FORM_FIELDS.map((field) => person[field]);
  return createHash("sha256")
    .update(JSON.stringify([person.id, fields, [...teamIds].sort((a, b) => a - b)]))
    .digest("hex");
}

/**
 * What decides a person's accounts: whose they are, what they may do, where
 * a first password goes, and when the schedule starts or ends them. Someone
 * with a lower role in this app than the person changes none of these.
 */
const ACCESS_FIELDS = {
  workEmail: "work email",
  personalEmail: "personal email",
  username: "username",
  accessProfileId: "access profile",
  teamIds: "teams",
  startDate: "start date",
  endDate: "end date",
} as const;
type AccessField = keyof typeof ACCESS_FIELDS;

/** The access fields the save would change. Compares what is saved, so an unchanged form changes none. */
function changedAccess(person: Person, currentTeamIds: number[], values: Values): AccessField[] {
  const email = (value: string | null | undefined) => (value ?? "").trim().toLowerCase();
  const ids = (list: number[]) => [...list].sort((a, b) => a - b).join();
  const changed: Record<AccessField, boolean> = {
    workEmail: email(person.workEmail) !== email(values.workEmail),
    personalEmail: email(person.personalEmail) !== email(values.personalEmail),
    username: person.username !== values.username,
    accessProfileId: person.accessProfileId !== values.accessProfileId,
    teamIds: ids(currentTeamIds) !== ids(values.teamIds),
    startDate: person.startDate !== values.startDate,
    endDate: person.endDate !== values.endDate,
  };
  return (Object.keys(changed) as AccessField[]).filter((key) => changed[key]);
}

/**
 * Refuses a saved work email that belongs to an app user with a higher role:
 * the schedule would change or disable that user's accounts for this person.
 */
async function refuseEmailOfHigherRole(personId: number, actor: Actor): Promise<void> {
  if (await higherRole(personId, actor))
    throw validationError({
      workEmail: "Someone with a higher role in this app uses this address. Only an admin can enter it here.",
    });
}

/** An app user of the person whose role is above the actor's, if any. */
async function higherRole(personId: number, actor: Actor): Promise<User | null> {
  return isOperator(actor) ? null : higherRoleAppUser({ id: personId }, actor);
}

/** Refuses values that would give a role in this app above the actor's (staff-groups.ts). */
async function refuseAssignment(
  actor: Actor,
  before: Parameters<typeof refusedAssignment>[1],
  after: Parameters<typeof refusedAssignment>[2],
): Promise<void> {
  if (isOperator(actor)) return;
  const refused = await refusedAssignment(actor, before, after);
  if (Object.keys(refused).length > 0) throw validationError(refused);
}

/** Adds a person from the person form, and audits it. */
export async function addPerson(input: Input, actor: Actor): Promise<Person> {
  return atomic(async () => {
    const values = await clean(input, null);
    await refuseAssignment(actor, null, values);
    const { teamIds, ...row } = values;
    const [created] = await q().insert(people).values(row).returning();
    await refuseEmailOfHigherRole(created!.id, actor);
    await setTeams(created!.id, teamIds);
    await record("person.created", `Added ${fullName(created!)}`, {
      actor,
      personId: created!.id,
      target: { type: "person", id: created!.id },
    });
    return created!;
  });
}

/**
 * Saves the edit form of an existing person and audits it. Returns the
 * page's message, and whether access changed (an access update applies it).
 */
export async function updatePerson(
  id: number,
  input: z.output<typeof personUpdateSchema>,
  actor: Actor,
): Promise<{ message: string; info: boolean }> {
  return atomic(async () => {
    await personOr404(id);
    const person = await lockPerson(id);
    const currentTeamIds = await teamIdsOf(id);
    if (input.editVersion !== undefined && input.editVersion !== editVersion(person, currentTeamIds)) {
      throw conflict("This person changed while you were editing. Copy your changes, then reload the page.");
    }
    const { teamIds, ...values } = await clean(input, id);
    const higher = await higherRole(id, actor);
    if (higher?.role === "superadmin")
      throw new AppError(403, "forbidden", "Only superadmins can manage a superadmin's person record.");
    if (higher) {
      // An unchanged form assigns no default profile to someone without one.
      if (input.accessProfileId === person.accessProfileId) values.accessProfileId = person.accessProfileId;
      const refused = changedAccess(person, currentTeamIds, { ...values, teamIds });
      if (refused.length > 0) {
        throw validationError(
          Object.fromEntries(
            refused.map((key) => [key, `Only an admin can change this person's ${ACCESS_FIELDS[key]}.`]),
          ),
        );
      }
    }
    await refuseAssignment(actor, { ...person, teamIds: currentTeamIds }, { ...values, teamIds });
    const { saved, changed } = await changePerson(person, values);
    if (!higher) await refuseEmailOfHigherRole(id, actor);
    const teamsChanged = await setTeams(id, teamIds);
    await record("person.updated", `Edited ${fullName(saved)}`, {
      actor,
      personId: id,
      target: { type: "person", id },
      details: { fields: [...changed.map(fieldName), ...(teamsChanged ? ["teams"] : [])].sort() },
    });
    const accessChanged = changed.includes("accessProfileId") || teamsChanged;
    const hint =
      accessChanged && hasAccess(saved)
        ? "Access changed. Start an access update to apply it in the connected apps. "
        : "";
    return { message: `${hint}Saved ${fullName(saved)}.`, info: accessChanged };
  });
}

/** Adds a person to one team, e.g. the one their department suggests. Returns the page's message. */
export async function joinTeam(id: number, teamId: number, actor: User): Promise<string> {
  return atomic(async () => {
    await personOr404(id);
    const person = await lockPerson(id);
    const higher = await higherRole(id, actor);
    if (higher?.role === "superadmin")
      throw new AppError(403, "forbidden", "Only superadmins can manage a superadmin's teams.");
    if (higher) throw new AppError(403, "forbidden", "Only an admin can change this person's teams.");
    const [team] = await q().select().from(teams).where(eq(teams.id, teamId));
    if (!team) throw validationError({ teamId: INVALID_CHOICE });
    const current = { ...person, teamIds: await teamIdsOf(id) };
    const refused = await refusedAssignment(actor, current, {
      ...current,
      teamIds: [...current.teamIds, team.id],
    });
    // The page has no field to show it at.
    if (refused.teamIds) throw new AppError(403, "forbidden", refused.teamIds);
    if (!(await addToTeam(id, team.id))) return `${fullName(person)} is in team ${team.name} already.`;
    await record("person.updated", `Added ${fullName(person)} to team ${team.name}`, {
      actor,
      personId: id,
      target: { type: "person", id },
      details: { fields: ["teams"] },
    });
    const hint = hasAccess(person) ? " Start an access update to apply it in the connected apps." : "";
    return `Added ${fullName(person)} to team ${team.name}.${hint}`;
  });
}
