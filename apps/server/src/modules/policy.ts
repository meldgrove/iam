import { reviewChange } from "../engine/review";
import { Hono } from "hono";
import { and, asc, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import {
  profileInputSchema,
  teamInputSchema,
  type GroupConnection,
  type ProfileDetail,
  type ProfileRow,
  type TeamDetail,
  type TeamRow,
  type TeamSource,
} from "@iam/shared/api/iam";
import { PERSON_TYPE_LABELS, type PersonType } from "@iam/shared/labels";
import {
  accessProfiles,
  connections,
  people,
  personTeams,
  profileGrantGroups,
  profileGrants,
  providerGroups,
  teamGroups,
  teams,
  type ProviderGroup,
  type User,
} from "../db/schema";
import { atomic, q } from "../db/tx";
import type { AppEnv } from "../http/env";
import { idParam, jsonBody, requireRole } from "../http/middleware";
import { AppError, notFound, validationError } from "../core/errors";
import { isOperator, record, type Operator } from "../engine/audit";
import { adapterClassOf, isProvisioning, supportsGroups } from "../engine/connections";
import { fullName } from "../engine/people";
import { groupLabel } from "../engine/policy";
import { aRole, groupAndRole, staffGroupAmong } from "../engine/staff-groups";
import { teamNames, teamsOf } from "../engine/teams";

/**
 * Teams and access profiles: the policy that decides desired access. The
 * routes and the operator commands (`cli teams`, `cli profiles`, `cli
 * groups`) call the same functions.
 */
const router = new Hono<AppEnv>();

/** Who saves a team or profile: an admin, or the operator. */
type Actor = Pick<User, "id" | "email" | "role"> | Operator;

export const teamRoster = (id: number) =>
  sql`${people.id} IN (SELECT person_id FROM iam_person_teams WHERE team_id=${id})`;

/** Account connections with their selectable groups. */
export async function groupConnections(): Promise<GroupConnection[]> {
  const rows = (await q().select().from(connections).orderBy(asc(connections.name))).filter(isProvisioning);
  const groups =
    rows.length === 0
      ? []
      : await q()
          .select()
          .from(providerGroups)
          .where(
            and(
              inArray(
                providerGroups.connectionId,
                rows.map((row) => row.id),
              ),
              eq(providerGroups.missing, false),
            ),
          )
          .orderBy(asc(providerGroups.path), asc(providerGroups.name), asc(providerGroups.id));
  return rows.map((connection) => ({
    id: connection.id,
    name: connection.name,
    enabled: connection.enabled,
    mode: connection.mode,
    groupLabel: adapterClassOf(connection)?.groupLabel ?? "Groups",
    supportsGroups: supportsGroups(connection),
    groups: groups
      .filter((group) => group.connectionId === connection.id)
      .map((group) => ({ id: group.id, label: groupLabel(group) })),
  }));
}

/** The choices of the team and profile forms, which only admins use (as in the Django version). */
router.get("/group-connections", async (c) => {
  requireRole(c, "admin");
  return c.json(await groupConnections());
});

async function groupsById(ids: number[]): Promise<ProviderGroup[]> {
  if (ids.length === 0) return [];
  return q()
    .select()
    .from(providerGroups)
    .where(inArray(providerGroups.id, [...new Set(ids)]));
}

const labelsOf = async (rows: { connectionId: number; group: ProviderGroup }[]) => {
  const names = new Map(
    (await q().select({ id: connections.id, name: connections.name }).from(connections)).map((row) => [
      row.id,
      row.name,
    ]),
  );
  return rows.map((row) => ({ label: groupLabel(row.group), connection: names.get(row.connectionId) ?? "" }));
};

// -- teams --------------------------------------------------------------------------

export async function teamList(): Promise<TeamRow[]> {
  const rows = await q()
    .select({
      team: teams,
      // As the team's page: without archived people.
      memberCount: sql<number>`(select count(*) from "iam_person_teams" as member join "iam_person" as person on person.id = member.person_id where member.team_id = "iam_team"."id" and person.status <> 'archived')`,
    })
    .from(teams)
    .orderBy(asc(teams.name));
  const groups = await q()
    .select({ teamId: teamGroups.teamId, group: providerGroups })
    .from(teamGroups)
    .innerJoin(providerGroups, eq(providerGroups.id, teamGroups.providerGroupId))
    .orderBy(asc(providerGroups.path), asc(providerGroups.name));
  const body: TeamRow[] = [];
  for (const { team, memberCount } of rows) {
    const own = groups.filter((row) => row.teamId === team.id);
    body.push({
      id: team.id,
      name: team.name,
      description: team.description,
      memberCount: Number(memberCount),
      groups: await labelsOf(own.map((row) => ({ connectionId: row.group.connectionId, group: row.group }))),
      source: await sourceOf(team.sourceGroupId),
    });
  }
  return body;
}

/** The group a team is made from, if any. */
async function sourceOf(groupId: number | null): Promise<TeamSource | null> {
  if (groupId === null) return null;
  const [row] = await q()
    .select({ group: providerGroups, connection: connections.name })
    .from(providerGroups)
    .innerJoin(connections, eq(connections.id, providerGroups.connectionId))
    .where(eq(providerGroups.id, groupId));
  return row
    ? {
        id: row.group.id,
        label: groupLabel(row.group),
        connection: row.connection,
        missing: row.group.missing,
      }
    : null;
}

router.get("/teams", async (c) => {
  requireRole(c, "viewer");
  return c.json(await teamList());
});

export async function teamDetail(id: number): Promise<TeamDetail> {
  const [team] = await q().select().from(teams).where(eq(teams.id, id));
  if (!team) throw notFound();
  const members = await q()
    .select({ person: people, profile: accessProfiles.name })
    .from(personTeams)
    .innerJoin(people, eq(people.id, personTeams.personId))
    .leftJoin(accessProfiles, eq(accessProfiles.id, people.accessProfileId))
    .where(and(eq(personTeams.teamId, team.id), ne(people.status, "archived")))
    .orderBy(asc(people.lastName), asc(people.firstName));
  const groups = await q()
    .select({ group: providerGroups, connection: connections.name })
    .from(teamGroups)
    .innerJoin(providerGroups, eq(providerGroups.id, teamGroups.providerGroupId))
    .innerJoin(connections, eq(connections.id, providerGroups.connectionId))
    .where(eq(teamGroups.teamId, team.id))
    .orderBy(asc(connections.name), asc(providerGroups.path), asc(providerGroups.name));
  const body: TeamDetail = {
    id: team.id,
    name: team.name,
    description: team.description,
    source: await sourceOf(team.sourceGroupId),
    members: members.map(({ person, profile }) => ({
      id: person.id,
      name: fullName(person),
      status: person.status,
      accessProfile: profile,
    })),
    groups: groups.map(({ group, connection }) => ({
      id: group.id,
      label: groupLabel(group),
      connection,
      missing: group.missing,
    })),
    groupIds: groups.map(({ group }) => group.id),
  };
  return body;
}

router.get("/teams/:id", async (c) => {
  requireRole(c, "viewer");
  return c.json(await teamDetail(idParam(c)));
});

export async function saveTeam(
  id: number | null,
  input: ReturnType<typeof teamInputSchema.parse>,
  actor: Actor,
): Promise<number> {
  const taken = await q()
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.name, input.name), id ? ne(teams.id, id) : undefined))
    .limit(1);
  if (taken.length > 0) throw validationError({ name: "Team with this Name already exists." });
  const [current] = id === null ? [] : await q().select().from(teams).where(eq(teams.id, id));
  const source = await sourceOf(current?.sourceGroupId ?? null);
  if (source && current && input.name !== current.name) {
    throw validationError({
      name: `The name comes from the group ${source.label} at ${source.connection}. Rename the group there.`,
    });
  }
  if (!isOperator(actor)) {
    // The schedule applies a team's groups without an actor, so a group that
    // gives a role above the admin's own must be refused here. Groups the team
    // has already stay: someone with that role put them there.
    const held =
      id === null
        ? []
        : await q()
            .select({ id: teamGroups.providerGroupId })
            .from(teamGroups)
            .where(eq(teamGroups.teamId, id));
    const added = input.groupIds.filter((groupId) => !held.some((group) => group.id === groupId));
    const refused = await staffGroupAmong(added, actor);
    if (refused)
      throw validationError({
        groupIds: `Only ${aRole(refused.role)} can give a team ${groupAndRole(refused)}.`,
      });
  }
  // The group a team is made from stays one of its groups.
  const groupIds = source ? [...new Set([...input.groupIds, source.id])] : input.groupIds;
  return atomic(async () => {
    let teamId = id;
    if (teamId === null) {
      const [created] = await q()
        .insert(teams)
        .values({ name: input.name, description: input.description })
        .returning();
      teamId = created!.id;
    } else {
      await q()
        .update(teams)
        .set({ name: input.name, description: input.description })
        .where(eq(teams.id, teamId));
    }
    const groups = await groupsById(groupIds);
    await q().delete(teamGroups).where(eq(teamGroups.teamId, teamId));
    if (groups.length > 0) {
      await q()
        .insert(teamGroups)
        .values(groups.map((group) => ({ teamId: teamId!, providerGroupId: group.id })));
    }
    const sorted = [...groups].sort((a, b) => groupLabel(a).localeCompare(groupLabel(b)));
    await record("team.saved", `Saved team ${input.name}`, {
      actor,
      target: { type: "team", id: teamId },
      details: { groups: sorted.map(groupLabel) },
    });
    return teamId;
  });
}

router.post("/teams", async (c) => {
  const user = requireRole(c, "admin");
  const input = await jsonBody(c, teamInputSchema);
  const id = await saveTeam(null, input, user);
  return c.json({ id, message: `Saved team ${input.name}.` }, 201);
});

router.put("/teams/:id", async (c) => {
  const user = requireRole(c, "admin");
  const id = idParam(c);
  const [team] = await q().select().from(teams).where(eq(teams.id, id));
  if (!team) throw notFound();
  const input = await jsonBody(c, teamInputSchema);
  await reviewChange(
    user,
    ["team", id, input],
    c.req.query("review"),
    () => saveTeam(id, input, user),
    teamRoster(id),
  );
  return c.json({ id, message: `Saved team ${input.name}.` });
});

/** Deletes a team; its members keep their access profile and lose its groups at their next access update. */
export async function deleteTeam(id: number, actor: Actor): Promise<string> {
  const [team] = await q().select().from(teams).where(eq(teams.id, id));
  if (!team) throw notFound();
  await atomic(async () => {
    await q().delete(teams).where(eq(teams.id, team.id));
    await record("team.deleted", `Deleted team ${team.name}`, { actor });
  });
  return `Deleted team ${team.name}.`;
}

router.delete("/teams/:id", async (c) => {
  const user = requireRole(c, "admin");
  const id = idParam(c);
  return c.json({
    message: await reviewChange(
      user,
      ["remove team", id],
      c.req.query("review"),
      () => deleteTeam(id, user),
      teamRoster(id),
    ),
  });
});

// -- access profiles --------------------------------------------------------------

async function grantsOf(profileIds: number[]) {
  if (profileIds.length === 0) return [];
  const grants = await q()
    .select({ grant: profileGrants, connection: connections })
    .from(profileGrants)
    .innerJoin(connections, eq(connections.id, profileGrants.connectionId))
    .where(inArray(profileGrants.profileId, profileIds))
    .orderBy(asc(connections.name));
  const groups =
    grants.length === 0
      ? []
      : await q()
          .select({ grantId: profileGrantGroups.profileGrantId, group: providerGroups })
          .from(profileGrantGroups)
          .innerJoin(providerGroups, eq(providerGroups.id, profileGrantGroups.providerGroupId))
          .where(
            inArray(
              profileGrantGroups.profileGrantId,
              grants.map((row) => row.grant.id),
            ),
          )
          .orderBy(asc(providerGroups.path), asc(providerGroups.name));
  return grants.map((row) => ({
    ...row,
    groups: groups.filter((item) => item.grantId === row.grant.id).map((item) => item.group),
  }));
}

export async function profileList(): Promise<ProfileRow[]> {
  const rows = await q()
    .select({
      profile: accessProfiles,
      // As the profile's page: without archived people.
      peopleCount: sql<number>`(select count(*) from "iam_person" as holder where holder.access_profile_id = "iam_accessprofile"."id" and holder.status <> 'archived')`,
    })
    .from(accessProfiles)
    .orderBy(asc(accessProfiles.name));
  const grants = await grantsOf(rows.map((row) => row.profile.id));
  const body: ProfileRow[] = rows.map(({ profile, peopleCount }) => ({
    id: profile.id,
    name: profile.name,
    description: profile.description,
    defaultFor: profile.defaultFor as PersonType[],
    peopleCount: Number(peopleCount),
    grants: grants
      .filter((row) => row.grant.profileId === profile.id)
      .map((row) => ({ connection: row.connection.name, groups: row.groups.map(groupLabel) })),
  }));
  return body;
}

router.get("/profiles", async (c) => {
  requireRole(c, "viewer");
  return c.json(await profileList());
});

export async function profileDetail(id: number): Promise<ProfileDetail> {
  const [profile] = await q().select().from(accessProfiles).where(eq(accessProfiles.id, id));
  if (!profile) throw notFound();
  const members = await q()
    .select({ person: people })
    .from(people)
    .where(and(eq(people.accessProfileId, profile.id), ne(people.status, "archived")))
    .orderBy(asc(people.lastName), asc(people.firstName))
    .limit(200);
  const memberships = await teamsOf(members.map((row) => row.person.id));
  const body: ProfileDetail = {
    id: profile.id,
    name: profile.name,
    description: profile.description,
    defaultFor: profile.defaultFor as PersonType[],
    grants: (await grantsOf([profile.id])).map((row) => ({
      connection: { id: row.connection.id, name: row.connection.name, enabled: row.connection.enabled },
      groups: row.groups.map((group) => ({ id: group.id, label: groupLabel(group), missing: group.missing })),
    })),
    people: members.map(({ person }) => ({
      id: person.id,
      name: fullName(person),
      status: person.status,
      team: teamNames(memberships.get(person.id)),
    })),
  };
  return body;
}

router.get("/profiles/:id", async (c) => {
  requireRole(c, "viewer");
  return c.json(await profileDetail(idParam(c)));
});

/**
 * Refuses to put a group into a profile that gives a role above the actor's,
 * and to make a profile with such a group a default: the schedule and the
 * people import apply both without an actor. What the profile has stays.
 */
async function checkStaffGroups(
  id: number | null,
  defaultFor: PersonType[],
  groupIds: number[],
  actor: Pick<User, "role">,
): Promise<void> {
  const held = new Set(
    id === null ? [] : (await grantsOf([id])).flatMap((row) => row.groups.map((group) => group.id)),
  );
  const added = await staffGroupAmong(
    groupIds.filter((groupId) => !held.has(groupId)),
    actor,
  );
  if (added)
    throw validationError({
      grants: `Only ${aRole(added.role)} can give an access profile ${groupAndRole(added)}.`,
    });
  const [current] =
    id === null ? [] : await q().select().from(accessProfiles).where(eq(accessProfiles.id, id));
  if (defaultFor.every((type) => (current?.defaultFor ?? []).includes(type))) return;
  const kept = await staffGroupAmong(groupIds, actor);
  if (kept)
    throw validationError({
      defaultFor: `Only ${aRole(kept.role)} can make this profile a default: it gives ${groupAndRole(kept)}.`,
    });
}

export async function saveProfile(
  id: number | null,
  input: ReturnType<typeof profileInputSchema.parse>,
  actor: Actor,
): Promise<number> {
  const errors: Record<string, string> = {};
  const taken = await q()
    .select({ id: accessProfiles.id })
    .from(accessProfiles)
    .where(and(eq(accessProfiles.name, input.name), id ? ne(accessProfiles.id, id) : undefined))
    .limit(1);
  if (taken.length > 0) errors.name = "Access profile with this Name already exists.";
  const others = await q()
    .select()
    .from(accessProfiles)
    .where(id ? ne(accessProfiles.id, id) : undefined)
    .orderBy(asc(accessProfiles.name));
  for (const other of others) {
    const overlap = input.defaultFor.filter((type) => (other.defaultFor ?? []).includes(type));
    if (overlap.length > 0) {
      const labels = [...new Set(overlap)]
        .sort()
        .map((type) => PERSON_TYPE_LABELS[type])
        .join(", ");
      errors.defaultFor = `${other.name} is already the default for ${labels}.`;
      break;
    }
  }
  if (Object.keys(errors).length > 0) throw validationError(errors);
  const accountConnections = (await q().select().from(connections)).filter(isProvisioning);
  const allowed = new Set(accountConnections.map((connection) => connection.id));
  const granted = new Map<number, number[]>();
  for (const grant of input.grants)
    if (allowed.has(grant.connectionId)) granted.set(grant.connectionId, grant.groupIds);
  if (!isOperator(actor)) await checkStaffGroups(id, input.defaultFor, [...granted.values()].flat(), actor);
  return atomic(async () => {
    let profileId = id;
    const values = {
      name: input.name,
      description: input.description,
      defaultFor: [...new Set(input.defaultFor)],
    };
    if (profileId === null) {
      const [created] = await q().insert(accessProfiles).values(values).returning();
      profileId = created!.id;
    } else {
      await q().update(accessProfiles).set(values).where(eq(accessProfiles.id, profileId));
    }
    await q()
      .delete(profileGrants)
      .where(
        and(
          eq(profileGrants.profileId, profileId),
          granted.size > 0 ? notInArray(profileGrants.connectionId, [...granted.keys()]) : undefined,
        ),
      );
    for (const [connectionId, groupIds] of granted) {
      await q().insert(profileGrants).values({ profileId, connectionId }).onConflictDoNothing();
      const [grant] = await q()
        .select()
        .from(profileGrants)
        .where(and(eq(profileGrants.profileId, profileId), eq(profileGrants.connectionId, connectionId)));
      const groups = (await groupsById(groupIds)).filter((group) => group.connectionId === connectionId);
      await q().delete(profileGrantGroups).where(eq(profileGrantGroups.profileGrantId, grant!.id));
      if (groups.length > 0) {
        await q()
          .insert(profileGrantGroups)
          .values(groups.map((group) => ({ profileGrantId: grant!.id, providerGroupId: group.id })));
      }
    }
    const saved = await grantsOf([profileId]);
    await record("profile.saved", `Saved access profile ${input.name}`, {
      actor,
      target: { type: "accessprofile", id: profileId },
      details: {
        grants: Object.fromEntries(saved.map((row) => [row.connection.name, row.groups.map(groupLabel)])),
      },
    });
    return profileId;
  });
}

router.post("/profiles", async (c) => {
  const user = requireRole(c, "admin");
  const input = await jsonBody(c, profileInputSchema);
  const id = await saveProfile(null, input, user);
  return c.json({ id, message: `Saved ${input.name}.` }, 201);
});

router.put("/profiles/:id", async (c) => {
  const user = requireRole(c, "admin");
  const id = idParam(c);
  const [profile] = await q().select().from(accessProfiles).where(eq(accessProfiles.id, id));
  if (!profile) throw notFound();
  const input = await jsonBody(c, profileInputSchema);
  await reviewChange(
    user,
    ["profile", id, input],
    c.req.query("review"),
    () => saveProfile(id, input, user),
    eq(people.accessProfileId, id),
  );
  return c.json({
    id,
    message: `Saved ${input.name}.`,
  });
});

/** Deletes an access profile that nobody has, archived people included: they can come back with it. */
export async function deleteProfile(id: number, actor: Actor): Promise<string> {
  const [profile] = await q().select().from(accessProfiles).where(eq(accessProfiles.id, id));
  if (!profile) throw notFound();
  const assigned = await q()
    .selectDistinct({ archived: sql<boolean>`${people.status} = 'archived'` })
    .from(people)
    .where(eq(people.accessProfileId, profile.id));
  if (assigned.length > 0) {
    const who = assigned.every((row) => row.archived) ? "archived people" : "people";
    throw new AppError(409, "protected", `${profile.name} is still assigned to ${who}.`);
  }
  await atomic(async () => {
    await q().delete(accessProfiles).where(eq(accessProfiles.id, profile.id));
    await record("profile.deleted", `Deleted access profile ${profile.name}`, { actor });
  });
  return `Deleted access profile ${profile.name}.`;
}

router.delete("/profiles/:id", async (c) => {
  const user = requireRole(c, "admin");
  return c.json({ message: await deleteProfile(idParam(c), user) });
});

export default router;
