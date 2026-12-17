import { createHash } from "node:crypto";
import { Hono } from "hono";
import { and, asc, eq, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import {
  addToTeamSchema,
  personInputSchema,
  personUpdateSchema,
  startWorkflowSchema,
  WORKFLOW_KINDS,
  type AccessRow,
  type PersonDetail,
  type PersonOptions,
  type PersonRow,
} from "@iam/shared/api/iam";
import { OPEN_JOB_STATUSES, WORKFLOW_KIND_LABELS } from "@iam/shared/labels";
import { today } from "../core/time";
import {
  accessProfiles,
  accounts,
  auditEvents,
  connections,
  jobs,
  people,
  personTeams,
  tasks,
  teams,
  workflows,
  type Person,
  type User,
  type WorkflowKind,
} from "../db/schema";
import { atomic, q } from "../db/tx";
import type { AppEnv } from "../http/env";
import { idParam, jsonBody, requireRole } from "../http/middleware";
import { AppError, conflict, notFound, validationError } from "../http/errors";
import { isOperator, record, type Operator } from "../engine/audit";
import {
  archivePerson,
  canArchive,
  canStart,
  higherRoleAppUser,
  LifecycleError,
  startWorkflow,
} from "../engine/lifecycle";
import { fullName, lockPerson, loginName } from "../engine/people";
import { entitledAccess } from "../engine/policy";
import { refusedAssignment } from "../engine/staff-groups";
import { defaultProfileFor } from "../engine/sync";
import { addToTeam, setTeams, suggestedTeams, teamIdsOf, teamNames, teamsOf } from "../engine/teams";
import { eventRows, jobRows, pageNumber, paginate, countOf, taskRows, workflowRows, iso } from "./rows";

const router = new Hono<AppEnv>();
const PER_PAGE = 50;

const like = (value: string) => `%${value.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;

router.get("/people", async (c) => {
  requireRole(c, "viewer");
  const search = (c.req.query("q") ?? "").trim();
  const status = c.req.query("status") ?? "";
  const team = c.req.query("team") ?? "";
  const filters: (SQL | undefined)[] = [];
  if (search) {
    const pattern = like(search);
    filters.push(
      or(
        sql`${people.firstName} ilike ${pattern}`,
        sql`${people.lastName} ilike ${pattern}`,
        sql`${people.workEmail} ilike ${pattern}`,
        sql`${people.username} ilike ${pattern}`,
        // A full name, e.g. "Ada Lovelace".
        sql`(${people.firstName} || ' ' || ${people.lastName}) ilike ${pattern}`,
      ),
    );
  }
  if (status) filters.push(eq(people.status, status as Person["status"]));
  else if (!search) filters.push(ne(people.status, "archived"));
  if (/^[0-9]+$/.test(team)) {
    filters.push(
      sql`exists (select 1 from ${personTeams} where ${personTeams.personId} = ${people.id} and ${personTeams.teamId} = ${Number(team)})`,
    );
  }
  const where = and(...filters);
  const total = await countOf(people, where);
  const page = await paginate<PersonRow>(
    total,
    pageNumber(c.req.query("page")),
    PER_PAGE,
    async (limit, offset) => {
      const rows = await q()
        .select({ person: people, profile: accessProfiles.name })
        .from(people)
        .leftJoin(accessProfiles, eq(accessProfiles.id, people.accessProfileId))
        .where(where)
        .orderBy(asc(people.lastName), asc(people.firstName), asc(people.id))
        .limit(limit)
        .offset(offset);
      const memberships = await teamsOf(rows.map((row) => row.person.id));
      return rows.map(({ person, profile }) => ({
        id: person.id,
        name: fullName(person),
        workEmail: person.workEmail,
        personType: person.personType,
        status: person.status,
        team: teamNames(memberships.get(person.id)),
        accessProfile: profile,
        startDate: person.startDate,
        endDate: person.endDate,
      }));
    },
  );
  return c.json(page);
});

/**
 * The choices of the person form: teams, access profiles, and managers:
 * everyone not archived but the person, and the manager the person has.
 */
router.get("/people/options", async (c) => {
  requireRole(c, "viewer");
  const except = Number(c.req.query("person") ?? 0);
  const managers = await q()
    .select()
    .from(people)
    .where(
      except > 0
        ? and(
            ne(people.id, except),
            or(
              ne(people.status, "archived"),
              sql`${people.id} = (select person.manager_id from "iam_person" as person where person.id = ${except})`,
            ),
          )
        : ne(people.status, "archived"),
    )
    .orderBy(asc(people.lastName), asc(people.firstName), asc(people.id));
  const body: PersonOptions = {
    teams: (await q().select().from(teams).orderBy(asc(teams.name))).map((team) => ({
      id: team.id,
      name: team.name,
    })),
    profiles: (await q().select().from(accessProfiles).orderBy(asc(accessProfiles.name))).map((profile) => ({
      id: profile.id,
      name: profile.name,
      defaultFor: profile.defaultFor as PersonOptions["profiles"][number]["defaultFor"],
    })),
    managers: managers.map((person) => ({ id: person.id, name: fullName(person) })),
  };
  return c.json(body);
});

/** Who adds or edits a person: an app user, or the operator (`cli people`, with a superadmin's rights). */
type Actor = User | Operator;

export async function personOr404(id: number): Promise<Person> {
  const [person] = await q().select().from(people).where(eq(people.id, id));
  if (!person) throw notFound();
  return person;
}

router.get("/people/:id", async (c) => {
  const user = requireRole(c, "viewer");
  const person = await personOr404(idParam(c));
  const ref = async (table: typeof accessProfiles, id: number | null) => {
    if (id === null) return null;
    const [row] = await q().select({ id: table.id, name: table.name }).from(table).where(eq(table.id, id));
    return row ?? null;
  };
  const manager = person.managerId === null ? null : await personOr404(person.managerId).catch(() => null);
  const [source] =
    person.sourceConnectionId === null
      ? []
      : await q().select().from(connections).where(eq(connections.id, person.sourceConnectionId));
  const personAccounts = await q().select().from(accounts).where(eq(accounts.personId, person.id));
  const byConnection = new Map(personAccounts.map((account) => [account.connectionId, account]));
  const entitled = await entitledAccess(person);
  const connectionIds = [...new Set([...entitled.keys(), ...byConnection.keys()])];
  const shown =
    connectionIds.length === 0
      ? []
      : await q()
          .select()
          .from(connections)
          .where(inArray(connections.id, connectionIds))
          .orderBy(asc(connections.name));
  const accessRows: AccessRow[] = shown.map((connection) => {
    const grant = entitled.get(connection.id);
    const account = byConnection.get(connection.id);
    return {
      connection: { id: connection.id, name: connection.name },
      grant: grant
        ? {
            groups: [...grant.groups.values()].map((group) => ({
              label: group.path || group.name,
              reasons: [...(grant.reasons.get(group.externalId) ?? [])].sort(),
            })),
          }
        : null,
      account: account
        ? {
            label: account.username || account.email || "",
            status: account.status,
            observedAt: iso(account.observedAt),
          }
        : null,
    };
  });
  const memberships = (await teamsOf([person.id])).get(person.id) ?? [];
  const body: PersonDetail = {
    editVersion: editVersion(
      person,
      memberships.map((team) => team.id),
    ),
    id: person.id,
    firstName: person.firstName,
    lastName: person.lastName,
    name: fullName(person),
    workEmail: person.workEmail,
    personalEmail: person.personalEmail,
    username: person.username,
    loginName: loginName(person),
    jobTitle: person.jobTitle,
    personType: person.personType,
    status: person.status,
    teams: memberships,
    department: person.department,
    suggestedTeams: await suggestedTeams(person),
    manager: manager ? { id: manager.id, name: fullName(manager) } : null,
    accessProfile: await ref(accessProfiles, person.accessProfileId),
    startDate: person.startDate,
    endDate: person.endDate,
    contractEndDate: person.contractEndDate,
    terminationDate: person.terminationDate,
    lastDayAtWork: person.lastDayAtWork,
    source: source ? { connection: source.name, id: person.sourceId } : null,
    notes: person.notes,
    onboardingPaused: person.onboardingPaused,
    today: today(),
    accessRows,
    workflows: await workflowRows(eq(workflows.personId, person.id), 20),
    openJobs: await jobRows(and(eq(jobs.personId, person.id), inArray(jobs.status, [...OPEN_JOB_STATUSES]))),
    tasks: await taskRows(eq(tasks.personId, person.id), 20),
    events: user.role === "superadmin" ? await eventRows(eq(auditEvents.personId, person.id), 30) : [],
    can: {
      onboard: await canStart(person, "onboarding"),
      update: await canStart(person, "access_update"),
      offboard: await canStart(person, "offboarding"),
      archive: await canArchive(person),
    },
  };
  return c.json(body);
});

/** A person's row, and the teams they are in. */
export type Values = Omit<typeof people.$inferInsert, "id"> & { teamIds: number[] };

/**
 * Validates the form as Django's PersonForm did, beyond the schema: choices
 * that exist, a unique work email. An archived person is no choice for a
 * manager, but `person` keeps the one they have.
 */
export async function cleanPerson(
  input: ReturnType<typeof personInputSchema.parse>,
  person: Pick<Person, "id" | "managerId"> | null,
): Promise<Values> {
  const errors: Record<string, string> = {};
  const workEmail = input.workEmail ? input.workEmail.toLowerCase() : null;
  if (workEmail) {
    const taken = await q()
      .select({ id: people.id })
      .from(people)
      .where(and(eq(people.workEmail, workEmail), person ? ne(people.id, person.id) : undefined))
      .limit(1);
    if (taken.length > 0) errors.workEmail = "Person with this Work email already exists.";
  }
  const exists = async (table: typeof accessProfiles | typeof people, id: number | null) => {
    if (id === null) return true;
    const [row] = await q().select({ id: table.id }).from(table).where(eq(table.id, id));
    return Boolean(row);
  };
  const invalidChoice = "Select a valid choice. That choice is not one of the available choices.";
  const teamIds = [...new Set(input.teamIds)];
  if (teamIds.length > 0) {
    const found = await q().select({ id: teams.id }).from(teams).where(inArray(teams.id, teamIds));
    if (found.length !== teamIds.length) errors.teamIds = invalidChoice;
  }
  if (!(await exists(accessProfiles, input.accessProfileId))) errors.accessProfileId = invalidChoice;
  if (input.managerId !== null && input.managerId !== person?.managerId) {
    const [manager] = await q().select().from(people).where(eq(people.id, input.managerId));
    if (!manager || manager.status === "archived" || manager.id === person?.id)
      errors.managerId = invalidChoice;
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

const FIELD_NAMES: Record<string, string> = {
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
  notes: "notes",
};

/** Only values the form replaces count. A workflow changing status leaves the form valid. */
function editVersion(person: Person, teamIds: number[]): string {
  const fields = Object.keys(FIELD_NAMES).map((field) => person[field as keyof Person]);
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
async function refuseEmailOfHigherRole(personId: number, actor: Pick<User, "role">): Promise<void> {
  if (await higherRoleAppUser({ id: personId }, actor))
    throw validationError({
      workEmail: "Someone with a higher role in this app uses this address. Only an admin can enter it here.",
    });
}

/** Adds a person from the checked values of the form, and audits it. */
export async function addPerson(values: Values, actor: Actor): Promise<Person> {
  return atomic(async () => {
    if (!isOperator(actor)) {
      const refused = await refusedAssignment(actor, null, values);
      if (Object.keys(refused).length > 0) throw validationError(refused);
    }
    const { teamIds, ...row } = values;
    const [created] = await q().insert(people).values(row).returning();
    if (!isOperator(actor)) await refuseEmailOfHigherRole(created!.id, actor);
    await setTeams(created!.id, teamIds);
    await record("person.created", `Added ${fullName(created!)}`, {
      actor,
      personId: created!.id,
      target: { type: "person", id: created!.id },
    });
    return created!;
  });
}

router.post("/people", async (c) => {
  const user = requireRole(c, "approver");
  const values = await cleanPerson(await jsonBody(c, personInputSchema), null);
  const person = await addPerson(values, user);
  return c.json({ id: person.id, message: `Added ${fullName(person)}.` }, 201);
});

/**
 * Saves the edit form of an existing person and audits it. Returns the
 * page's message, and whether access changed (an access update applies it).
 */
export async function updatePerson(
  id: number,
  input: ReturnType<typeof personUpdateSchema.parse>,
  actor: Actor,
): Promise<{ message: string; info: boolean }> {
  const result = await atomic(async () => {
    // The form saves the whole row: the lock keeps it from writing back a
    // status a workflow changed meanwhile.
    const person = await lockPerson(id);
    const currentTeamIds = await teamIdsOf(id);
    if (input.editVersion !== undefined && input.editVersion !== editVersion(person, currentTeamIds)) {
      throw conflict("This person changed while you were editing. Copy your changes, then reload the page.");
    }
    const values = await cleanPerson(input, person);
    // As Django's changed_data: the profile counts as changed when the choice
    // submitted differs from the saved one, before an empty choice becomes the default.
    const submitted: Values = { ...values, accessProfileId: input.accessProfileId };
    const changed = Object.keys(FIELD_NAMES).filter(
      (key) => (person[key as keyof Person] ?? null) !== (submitted[key as keyof Values] ?? null),
    );
    // The operator can manage every app user.
    const higher = !isOperator(actor) && (await higherRoleAppUser(person, actor));
    if (higher && higher.role === "superadmin")
      throw new AppError(403, "forbidden", "Only superadmins can manage a superadmin's person record.");
    if (higher) {
      // An unchanged form assigns no default profile to someone without one.
      if (input.accessProfileId === person.accessProfileId) values.accessProfileId = person.accessProfileId;
      const refused = changedAccess(person, currentTeamIds, values);
      if (refused.length > 0) {
        throw validationError(
          Object.fromEntries(
            refused.map((key) => [key, `Only an admin can change this person's ${ACCESS_FIELDS[key]}.`]),
          ),
        );
      }
    }
    if (!isOperator(actor)) {
      const refused = await refusedAssignment(actor, { ...person, teamIds: currentTeamIds }, values);
      if (Object.keys(refused).length > 0) throw validationError(refused);
    }
    const { teamIds, ...row } = values;
    const update: Partial<Person> = { ...row };
    if (changed.includes("startDate") || changed.includes("accessProfileId")) update.onboardingPaused = false;
    await q().update(people).set(update).where(eq(people.id, id));
    if (!higher && !isOperator(actor)) await refuseEmailOfHigherRole(id, actor);
    if (await setTeams(id, teamIds)) changed.push("teamIds");
    const saved = { ...person, ...update };
    const fields = { ...FIELD_NAMES, teamIds: "teams" };
    await record("person.updated", `Edited ${fullName(saved)}`, {
      actor,
      personId: id,
      target: { type: "person", id },
      details: { fields: changed.map((key) => fields[key as keyof typeof fields]!).sort() },
    });
    return { saved, changed };
  });
  const messages: string[] = [];
  const accessChanged = result.changed.includes("accessProfileId") || result.changed.includes("teamIds");
  if (accessChanged && (result.saved.status === "active" || result.saved.status === "onboarding")) {
    messages.push("Access changed. Start an access update to apply it in the connected apps.");
  }
  messages.push(`Saved ${fullName(result.saved)}.`);
  return { message: messages.join(" "), info: accessChanged };
}

router.put("/people/:id", async (c) => {
  const user = requireRole(c, "approver");
  const id = idParam(c);
  await personOr404(id);
  const input = await jsonBody(c, personUpdateSchema);
  return c.json({ id, ...(await updatePerson(id, input, user)) });
});

/** Adds a person to one team, e.g. the one their department suggests. */
router.post("/people/:id/teams", async (c) => {
  const user = requireRole(c, "approver");
  const id = idParam(c);
  await personOr404(id);
  const { teamId } = await jsonBody(c, addToTeamSchema);
  const message = await atomic(async () => {
    const person = await lockPerson(id);
    const higher = await higherRoleAppUser(person, user);
    if (higher?.role === "superadmin")
      throw new AppError(403, "forbidden", "Only superadmins can manage a superadmin's teams.");
    if (higher) throw new AppError(403, "forbidden", "Only an admin can change this person's teams.");
    const [team] = await q().select().from(teams).where(eq(teams.id, teamId));
    if (!team)
      throw validationError({
        teamId: "Select a valid choice. That choice is not one of the available choices.",
      });
    const current = { ...person, teamIds: await teamIdsOf(id) };
    const refused = await refusedAssignment(user, current, {
      ...current,
      teamIds: [...current.teamIds, team.id],
    });
    if (refused.teamIds) throw new AppError(403, "forbidden", refused.teamIds);
    if (!(await addToTeam(id, team.id))) return `${fullName(person)} is in team ${team.name} already.`;
    await record("person.updated", `Added ${fullName(person)} to team ${team.name}`, {
      actor: user,
      personId: id,
      target: { type: "person", id },
      details: { fields: ["teams"] },
    });
    const applies = person.status === "active" || person.status === "onboarding";
    return `Added ${fullName(person)} to team ${team.name}.${applies ? " Start an access update to apply it in the connected apps." : ""}`;
  });
  return c.json({ id, message });
});

router.post("/people/:id/start/:kind", async (c) => {
  const user = requireRole(c, "approver");
  const id = idParam(c);
  await personOr404(id);
  const kind = c.req.param("kind") as WorkflowKind;
  if (!WORKFLOW_KINDS.includes(kind)) throw notFound();
  const { reason } = await jsonBody(c, startWorkflowSchema);
  try {
    const workflow = await startWorkflow(id, kind, { actor: user, reason: (reason ?? "").trim() });
    return c.json({
      id: workflow.id,
      message: `Started ${WORKFLOW_KIND_LABELS[workflow.kind].toLowerCase()}.`,
    });
  } catch (error) {
    if (error instanceof LifecycleError) throw new AppError(409, "lifecycle", error.message);
    throw error;
  }
});

router.post("/people/:id/archive", async (c) => {
  const user = requireRole(c, "approver");
  const id = idParam(c);
  const person = await personOr404(id);
  try {
    await archivePerson(id, { actor: user });
  } catch (error) {
    if (error instanceof LifecycleError) throw new AppError(409, "lifecycle", error.message);
    throw error;
  }
  return c.json({ id, message: `Archived ${fullName(person)}.` });
});

export default router;
