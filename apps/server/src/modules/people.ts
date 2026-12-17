import type { Grant } from "../engine/policy";
import { membershipsOf, signIns } from "../engine/access-groups";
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
  providerGroups,
  tasks,
  teams,
  workflows,
  type PersonStatus,
  type WorkflowKind,
} from "../db/schema";
import { q } from "../db/tx";
import type { AppEnv } from "../http/env";
import { idParam, jsonBody, requireRole } from "../http/middleware";
import { notFound } from "../core/errors";
import { archivePerson, canArchive, canStart, startWorkflow } from "../engine/lifecycle";
import { canManage, fullName, loginName, personOr404 } from "../engine/people";
import { addPerson, editVersion, joinTeam, updatePerson } from "../engine/person-form";
import { entitledAccess } from "../engine/policy";
import { suggestedTeams, teamsOf } from "../engine/teams";
import {
  countOf,
  eventRows,
  iso,
  jobRows,
  pageNumber,
  paginate,
  personRows,
  taskRows,
  workflowRows,
} from "./rows";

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
  if (status) filters.push(eq(people.status, status as PersonStatus));
  else if (!search) filters.push(ne(people.status, "archived"));
  if (/^[0-9]+$/.test(team)) {
    filters.push(
      sql`exists (select 1 from ${personTeams} where ${personTeams.personId} = ${people.id} and ${personTeams.teamId} = ${Number(team)})`,
    );
  }
  const where = and(...filters);
  const total = await countOf(people, where);
  const page = await paginate<PersonRow>(total, pageNumber(c.req.query("page")), PER_PAGE, (limit, offset) =>
    personRows(where, limit, offset),
  );
  return c.json(page);
});

/** The choices of the person form: teams, access profiles and managers. */
router.get("/people/options", async (c) => {
  requireRole(c, "viewer");
  const except = Number(c.req.query("person") ?? 0);
  const managers = await q()
    .select()
    .from(people)
    .where(canManage(except > 0 ? except : null))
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
  const ended = ["offboarding", "offboarded", "archived"].includes(person.status);
  const entitled = ended ? new Map<number, Grant>() : await entitledAccess(person);
  const connectionIds = [...new Set([...entitled.keys(), ...byConnection.keys()])];
  const shown =
    connectionIds.length === 0
      ? []
      : await q()
          .select()
          .from(connections)
          .where(inArray(connections.id, connectionIds))
          .orderBy(asc(connections.name));
  const labels = new Map(
    (connectionIds.length
      ? await q().select().from(providerGroups).where(inArray(providerGroups.connectionId, connectionIds))
      : []
    ).map((g) => [g.connectionId + ":" + g.externalId, g.path || g.name]),
  );
  const accessRows: AccessRow[] = shown.map((connection) => {
    const grant = entitled.get(connection.id);
    const account = byConnection.get(connection.id);
    return {
      connection: { id: connection.id, name: connection.name },
      grant: grant
        ? {
            sources: [...grant.sources],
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
            groups:
              account.observedGroups?.map((key) => labels.get(connection.id + ":" + key) ?? key) ?? null,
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
    accessGroups: ended
      ? []
      : (await membershipsOf(person.id)).map(
          (g) => g.name + " · " + g.via + (g.until ? " through " + g.until : ""),
        ),
    signIns: (await signIns(person.id)).map((a) => [a.app, ...a.groups].join(" · ")),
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

router.post("/people", async (c) => {
  const user = requireRole(c, "approver");
  const person = await addPerson(await jsonBody(c, personInputSchema), user);
  return c.json({ id: person.id, message: `Added ${fullName(person)}.` }, 201);
});

router.put("/people/:id", async (c) => {
  const user = requireRole(c, "approver");
  const id = idParam(c);
  return c.json({ id, ...(await updatePerson(id, await jsonBody(c, personUpdateSchema), user)) });
});

/** Adds a person to one team, e.g. the one their department suggests. */
router.post("/people/:id/teams", async (c) => {
  const user = requireRole(c, "approver");
  const id = idParam(c);
  const { teamId } = await jsonBody(c, addToTeamSchema);
  return c.json({ id, message: await joinTeam(id, teamId, user) });
});

router.post("/people/:id/start/:kind", async (c) => {
  const user = requireRole(c, "approver");
  const id = idParam(c);
  await personOr404(id);
  const kind = c.req.param("kind") as WorkflowKind;
  if (!WORKFLOW_KINDS.includes(kind)) throw notFound();
  const { reason } = await jsonBody(c, startWorkflowSchema);
  const workflow = await startWorkflow(id, kind, { actor: user, reason: (reason ?? "").trim() });
  return c.json({
    id: workflow.id,
    message: `Started ${WORKFLOW_KIND_LABELS[workflow.kind].toLowerCase()}.`,
  });
});

router.post("/people/:id/archive", async (c) => {
  const user = requireRole(c, "approver");
  const id = idParam(c);
  const person = await personOr404(id);
  await archivePerson(id, { actor: user });
  return c.json({ id, message: `Archived ${fullName(person)}.` });
});

export default router;
