import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { and, eq, desc, sql, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  appName,
  groupInput,
  type AccessGroup,
  type Catalog,
  type GroupInput,
  type RequestRow,
  type MyAccess,
} from "@iam/shared/api/access";
import { config } from "../config";
import { currentSession } from "../auth/session";
import { lockBundledEditor } from "../auth/policy";
import { conflict, forbidden, notFound, unauthorized } from "../core/errors";
import { today } from "../core/time";
import {
  accessGroups,
  connections,
  accessRequests,
  accessSources,
  accessTargets,
  managedApps,
  people,
  teams,
  accessProfiles,
  users,
  profileGrants,
  teamGroups,
  providerGroups,
  type User,
} from "../db/schema";
import { atomic, q } from "../db/tx";
import { record } from "../engine/audit";
import { memberships, membershipsOf, signIns } from "../engine/access-groups";
import { fullName, lockPerson } from "../engine/people";
import { fingerprint, lockPolicy, overview, reviewChange } from "../engine/review";
import { startWorkflow } from "../engine/lifecycle";
import { higherRoleAppUser } from "../engine/rank";
import { groupLabel, teamPermissions } from "../engine/policy";
import { staffGroupsAbove } from "../engine/staff-groups";
import type { AppEnv } from "../http/env";
import { idParam, jsonBody, requireRole } from "../http/middleware";
import { groupConnections } from "./policy";

const router = new Hono<AppEnv>();

async function groups(): Promise<AccessGroup[]> {
  const rows = await q().select().from(accessGroups).orderBy(accessGroups.name);
  const sources = await q().select().from(accessSources).orderBy(accessSources.id);
  const targets = await q().select().from(accessTargets).orderBy(accessTargets.id);
  return rows.map((row) => {
    const own = sources.filter((s) => s.groupId === row.id);
    const grants = new Map<number, number[]>();
    for (const target of targets)
      if (target.groupId === row.id) {
        const ids = grants.get(target.connectionId) ?? [];
        if (target.providerId) ids.push(target.providerId);
        grants.set(target.connectionId, ids);
      }
    return {
      ...row,
      version: fingerprint([row, own, [...grants]]),
      profiles: own.flatMap((s) => (s.profileId ? [s.profileId] : [])),
      teams: own.flatMap((s) => (s.teamId ? [s.teamId] : [])),
      members: own.flatMap((s) => (s.personId ? [{ personId: s.personId, until: s.until }] : [])),
      accounts: [...grants.entries()].map(([connectionId, groupIds]) => ({ connectionId, groupIds })),
    };
  });
}
async function apps() {
  if (!config().IAM_BUNDLED) return [];
  const { rows } = await q().execute<{ app: string; client: string; managed: boolean }>(sql`
  SELECT c.app,c.client,m.app IS NOT NULL AS managed FROM bundled_clients c
  LEFT JOIN iam_managed_app m ON m.app=c.app ORDER BY c.app`);
  return rows.flatMap((r) => {
    const app = appName.safeParse(r.app);
    return app.success ? [{ ...r, app: app.data }] : [];
  });
}
async function catalog(): Promise<Catalog> {
  return {
    groups: await groups(),
    connections: await groupConnections(),
    backup:
      config().IAM_BUNDLED &&
      !!(await q().execute(sql`SELECT FROM bundled_clients WHERE app='backup'`)).rowCount,
    profileGrants: await q()
      .select({ profileId: profileGrants.profileId, connectionId: profileGrants.connectionId })
      .from(profileGrants),
    teamGroups: await q()
      .selectDistinct({ teamId: teamGroups.teamId, connectionId: providerGroups.connectionId })
      .from(teamGroups)
      .innerJoin(providerGroups, eq(providerGroups.id, teamGroups.providerGroupId)),
    apps: (await apps()).map(({ app, managed }) => ({ app, managed })),
    people: (await q().select().from(people).orderBy(people.lastName, people.firstName)).map((p) => ({
      id: p.id,
      name: fullName(p) + " · " + (p.workEmail || "#" + p.id) + " (" + p.status + ")",
    })),
    teams: await q().select({ id: teams.id, name: teams.name }).from(teams).orderBy(teams.name),
    profiles: await q()
      .select({ id: accessProfiles.id, name: accessProfiles.name })
      .from(accessProfiles)
      .orderBy(accessProfiles.name),
  };
}
router.get("/access-groups", async (c) => {
  requireRole(c, "viewer");
  return c.json(await catalog());
});

function validIds(ids: number[], choices: { id: number }[]) {
  const allowed = new Set(choices.map((r) => r.id));
  if (new Set(ids).size !== ids.length || ids.some((id) => !allowed.has(id)))
    throw conflict("Some choices changed or were repeated. Reload the page.");
}
function checkDate(until: string | null) {
  if (until && until < today()) throw conflict("Choose today or a later end date.");
}

function definitionChanged(old: AccessGroup, input: GroupInput) {
  const definition = (group: GroupInput) =>
    JSON.stringify([group.name, group.description, group.requestable, group.apps, group.accounts]);
  return definition(old) !== definition(input);
}

async function saveGroup(actor: User, old: AccessGroup | undefined, input: GroupInput) {
  const data = await catalog();
  if (data.groups.some((g) => g.id !== old?.id && g.name.toLowerCase() === input.name.toLowerCase()))
    throw conflict("An access group already has that name.");
  validIds(input.profiles, data.profiles);
  validIds(input.teams, data.teams);
  validIds(
    input.members.map((m) => m.personId),
    data.people,
  );
  for (const member of input.members) checkDate(member.until);
  validIds(
    input.accounts.map((a) => a.connectionId),
    data.connections,
  );
  const protectedGroups = await staffGroupsAbove({ role: "viewer" });
  for (const account of input.accounts) {
    validIds(account.groupIds, data.connections.find((c) => c.id === account.connectionId)!.groups);
    if (account.groupIds.some((id) => protectedGroups.has(id)))
      throw forbidden("Approve IAM staff roles separately.");
  }
  if (
    new Set(input.apps.map((a) => a.app)).size !== input.apps.length ||
    input.apps.some((a) => !data.apps.some((c) => c.app === a.app))
  )
    throw conflict("Choose registered applications only.");
  if (input.requestable && !input.accounts.length && !input.apps.length)
    throw conflict("Choose at least one app before accepting requests.");
  const values = {
    name: input.name,
    description: input.description,
    requestable: input.requestable,
    apps: input.apps,
    ...(!old || definitionChanged(old, input) ? { version: randomUUID() } : {}),
  };
  const [row] = old
    ? await q().update(accessGroups).set(values).where(eq(accessGroups.id, old.id)).returning()
    : await q().insert(accessGroups).values(values).returning();
  const groupId = row!.id;
  if (old) {
    // Keep the source id of each unchanged path. Adding a colleague must
    // not invalidate existing members' sign-in sessions.
    const previous = await q().select().from(accessSources).where(eq(accessSources.groupId, groupId));
    const remove = previous.filter((s) =>
      s.personId
        ? !input.members.some((m) => m.personId === s.personId && m.until === s.until)
        : s.profileId
          ? !input.profiles.includes(s.profileId)
          : !input.teams.includes(s.teamId!),
    );
    if (remove.length)
      await q()
        .delete(accessSources)
        .where(
          inArray(
            accessSources.id,
            remove.map((s) => s.id),
          ),
        );
    await q().delete(accessTargets).where(eq(accessTargets.groupId, groupId));
  }
  const sources = [
    ...input.members.map((m) => ({ groupId, ...m })),
    ...input.profiles.map((profileId) => ({ groupId, profileId })),
    ...input.teams.map((teamId) => ({ groupId, teamId })),
  ];
  if (sources.length) await q().insert(accessSources).values(sources).onConflictDoNothing();
  const targets = input.accounts.flatMap(({ connectionId, groupIds }) =>
    [null, ...groupIds].map((providerId) => ({ groupId, connectionId, providerId })),
  );
  if (targets.length) await q().insert(accessTargets).values(targets);
  await record("access_group.saved", "Saved access group " + input.name, {
    actor,
    target: { type: "access_group", id: groupId },
    details: { ...input, description: undefined },
  });
  return { id: groupId, message: "Saved " + input.name + "." };
}

const edit = z.object({
  id: z.number().int().positive().optional(),
  version: z.string().optional(),
  group: groupInput.nullable(),
});
router.post("/access-groups", async (c) => {
  const actor = requireRole(c, "admin");
  const body = await jsonBody(c, edit);
  const memberIds = body.group?.members.map((m) => m.personId) ?? [];
  const scope = sql`(${people.id} IN (SELECT person_id FROM ${memberships()} m WHERE m.group_id=${body.id ?? 0})
 OR ${people.id} = ANY(${sql.param(memberIds)}::bigint[])
 OR ${people.accessProfileId}=ANY(${sql.param(body.group?.profiles ?? [])}::bigint[])
 OR ${people.id} IN (SELECT person_id FROM iam_person_teams WHERE team_id=ANY(${sql.param(body.group?.teams ?? [])}::bigint[])))`;
  return c.json(
    await reviewChange(
      actor,
      body,
      c.req.query("review"),
      async () => {
        const old = body.id ? (await groups()).find((g) => g.id === body.id) : undefined;
        if (body.id && (!old || old.version !== body.version))
          throw conflict("The group changed. Reload before editing.");
        if (body.group?.apps.length || old?.apps.length) {
          requireRole(c, "superadmin");
          await lockBundledEditor(actor, actor.id);
        }
        if (old) {
          if (old.members.some((m) => m.until && m.until < today()))
            throw conflict("Wait for the worker to process expired memberships.");
          if (!body.group || definitionChanged(old, body.group))
            await q()
              .update(accessRequests)
              .set({ status: "cancelled", decision: "The group changed. Please request again." })
              .where(and(eq(accessRequests.groupId, old.id), eq(accessRequests.status, "open")));
        }
        if (body.group) return saveGroup(actor, old, body.group);
        if (!old) throw notFound();
        await q().delete(accessGroups).where(eq(accessGroups.id, old.id));
        await record("access_group.deleted", "Deleted access group " + old.name, {
          actor,
          target: { type: "access_group", id: old.id },
        });
        return { message: "Deleted " + old.name + "." };
      },
      scope,
    ),
  );
});

router.post("/applications/:app/migrate", async (c) => {
  const actor = requireRole(c, "superadmin");
  const app = appName.parse(c.req.param("app"));
  const client = (await apps()).find((a) => a.app === app);
  if (!client) throw notFound();
  if (client.managed) throw conflict("This application has already been migrated.");
  return c.json(
    await reviewChange(
      actor,
      client,
      c.req.query("review"),
      async () => {
        await lockBundledEditor(actor, actor.id);

        if (
          !(
            await q()
              .insert(managedApps)
              .values({ app, client: client.client })
              .onConflictDoNothing()
              .returning()
          ).length
        )
          throw conflict("This application has already been migrated.");
        const old = await q().execute(sql`DELETE FROM bundled_assignments a USING iam_user u
    WHERE a.app=${app} AND a.subject=u.oidc_subject AND u.person_id IS NOT NULL RETURNING u.id,a.groups`);
        await record("access.migrated", "Switched " + app + " to access groups for linked people", {
          actor,
          details: { previous: old.rows, app },
        });
        return { message: "Access groups now control " + app + " for linked people." };
      },
      sql`${people.id} IN (SELECT person_id FROM iam_user WHERE person_id IS NOT NULL)`,
      app,
    ),
  );
});

async function permissions(personIds: number[]) {
  const conns = await groupConnections();
  const managed = (await apps()).filter((a) => a.managed);
  const choices = await groups();
  const protectedGroups = await staffGroupsAbove({ role: "viewer" });
  const teams = await teamPermissions(personIds);
  return (personId: number, groupId?: number | null) =>
    choices
      .filter((g) => groupId === undefined || g.id === groupId)
      .map((g) => {
        const teamIds = new Set<number>();
        const permissions = g.accounts.flatMap((grant) => {
          const conn = conns.find((c) => c.id === grant.connectionId);
          if (!conn) return [];
          const labels = grant.groupIds
            .filter((id) => !protectedGroups.has(id))
            .map((id) => conn.groups.find((p) => p.id === id)?.label ?? "Unavailable group");
          // Granting an account can activate previously dormant team permissions.
          for (const row of teams) {
            const { group } = row;
            if (
              row.personId !== personId ||
              group.connectionId !== conn.id ||
              protectedGroups.has(group.id) ||
              grant.groupIds.includes(group.id) ||
              teamIds.has(group.id)
            )
              continue;
            teamIds.add(group.id);
            labels.push(groupLabel(group) + " (team)");
          }
          return [[conn.name + (conn.enabled ? "" : " (off)"), ...labels].join(" · ")];
        });
        for (const { app, groups } of g.apps)
          permissions.push(
            [
              "Sign in · " + app + (managed.some((a) => a.app === app) ? "" : " (awaiting migration)"),
              ...groups,
            ].join(" · "),
          );
        const review = fingerprint([personId, g.id, permissions, [...teamIds]]);
        return {
          id: g.id,
          name: g.name,
          description: g.description,
          requestable: g.requestable,
          permissions,
          review,
        };
      });
}

async function requestRows(personId?: number): Promise<RequestRow[]> {
  const rows = await q()
    .select({ request: accessRequests, firstName: people.firstName, lastName: people.lastName })
    .from(accessRequests)
    .innerJoin(people, eq(people.id, accessRequests.personId))
    .where(personId ? eq(accessRequests.personId, personId) : eq(accessRequests.status, "open"))
    .orderBy(desc(accessRequests.id));
  // Personal request history does not need a fresh approval preview.
  const preview =
    personId || !rows.length ? undefined : await permissions(rows.map((row) => row.request.personId));
  return rows.map(({ request: r, ...p }) => {
    const choice = preview?.(r.personId, r.groupId)[0];
    return {
      id: r.id,
      personId: r.personId,
      person: fullName(p),
      group: r.name,
      reason: r.reason,
      status: r.status,
      until: r.until,
      decision: r.decision,
      permissions: choice?.permissions ?? [],
      review: choice?.review,
    };
  });
}

router.get("/access-requests", async (c) => {
  requireRole(c, "approver");
  return c.json(await requestRows());
});
const decision = z.object({
  allow: z.boolean(),
  note: z.string().trim().max(1000),
  review: z.string().optional(),
});
router.post("/access-requests/:id", async (c) => {
  const actor = requireRole(c, "approver");
  const input = await jsonBody(c, decision);
  const id = idParam(c);
  return c.json(
    await atomic(async () => {
      await lockPolicy();
      const [found] = await q().select().from(accessRequests).where(eq(accessRequests.id, id));
      if (!found) throw notFound();
      const person = await lockPerson(found.personId);
      const [r] = await q()
        .select()
        .from(accessRequests)
        .where(and(eq(accessRequests.id, id), eq(accessRequests.status, "open")))
        .for("update");
      if (!r) throw conflict("This request is already closed.");
      if (
        actor.id === r.requester ||
        actor.personId === r.personId ||
        actor.email.toLowerCase() === person.workEmail?.toLowerCase()
      )
        throw forbidden("Someone else must review your request.");
      if (await higherRoleAppUser(person, actor))
        throw forbidden("Ask someone with a higher role to review this request.");
      if (input.allow) {
        const [group] = r.groupId
          ? await q().select().from(accessGroups).where(eq(accessGroups.id, r.groupId)).for("update")
          : [];
        if (!group?.requestable || group.version !== r.version || person.status !== "active")
          throw conflict("The group or person changed. Reject this request.");
        const [user] = await q().select().from(users).where(eq(users.id, r.requester)).for("share");
        if (!user?.isActive || user.personId !== person.id)
          throw conflict("The requester is no longer active.");
        checkDate(r.until);
        if ((await membershipsOf(person.id)).some((g) => g.id === group.id))
          throw conflict("This person already has access.");
        if (
          (
            await q()
              .select()
              .from(accessSources)
              .where(and(eq(accessSources.groupId, group.id), eq(accessSources.personId, person.id)))
          ).length
        )
          throw conflict("Wait for the worker to process the expired membership.");
        const [preview] = (await permissions([person.id]))(person.id, group.id);
        if (!preview || preview.review !== input.review)
          throw conflict("Permissions changed. Reload and review this request again.");
        await q().insert(accessSources).values({ personId: r.personId, groupId: group.id, until: r.until });
        const targets = await q()
          .selectDistinct({ id: accessTargets.connectionId })
          .from(accessTargets)
          .innerJoin(connections, eq(connections.id, accessTargets.connectionId))
          .where(and(eq(accessTargets.groupId, group.id), eq(connections.enabled, true)));
        if (targets.length)
          await startWorkflow(person.id, "access_update", {
            actor,
            connections: targets.map((t) => t.id),
            reason: "Approved " + r.name,
          });
      }
      const status = input.allow ? "approved" : "rejected";
      await q().update(accessRequests).set({ status, decision: input.note }).where(eq(accessRequests.id, id));
      await record("access_request." + status, "Access request " + status + " for " + r.name, {
        actor,
        personId: r.personId,
        target: { type: "access_request", id },
      });
      return { message: "Request " + status + "." };
    }),
  );
});

// App-only sessions are resolved here. They never enter staff middleware as
// a signed-in user and cannot open a directory, even with a stored IAM role.
const personal = z.union([
  z.object({ cancel: z.number().int().positive() }),
  z.object({
    groupId: z.number().int().positive(),
    reason: z.string().trim().min(1).max(1000),
    until: z.iso.date().nullable(),
  }),
]);
router.on(["GET", "POST"], "/my-access", async (c) => {
  if (config().IAM_NATIVE) throw notFound();
  const user = config().IAM_BUNDLED ? (await currentSession(c, true))?.user : c.get("user");
  if (!user) throw unauthorized();
  // Independent accounts can manage their sign-in without a person record.
  const bundledIssuer = config().IAM_BUNDLED ? config().oidcIssuer : undefined;
  if (bundledIssuer && !user.personId && c.req.method === "GET")
    return c.json({
      name: user.displayName || user.email,
      bundledIssuer,
      passkeysOnly: true,
    } satisfies MyAccess);
  if (!user.personId) throw forbidden("My access requires a linked person.");
  const personId = user.personId;
  return atomic(async () => {
    const person = await lockPerson(personId);
    if (person.status !== "active") throw forbidden("My access requires an active person.");
    const held = await membershipsOf(personId);
    if (c.req.method === "GET") {
      const current = await overview(person, await signIns(personId));
      const body: MyAccess = {
        name: fullName(person),
        bundledIssuer,
        access: current.labels,
        memberships: current.memberships,
        requests: await requestRows(personId),
        options: (await permissions([personId]))(personId)
          .filter((g) => g.requestable && !held.some((m) => m.id === g.id))
          .map(({ id, name, description, permissions }) => ({ id, name, description, permissions })),
      };
      return c.json(body);
    }
    const input = await jsonBody(c, personal);
    if ("cancel" in input) {
      const [r] = await q()
        .update(accessRequests)
        .set({ status: "cancelled" })
        .where(
          and(
            eq(accessRequests.id, input.cancel),
            eq(accessRequests.personId, personId),
            eq(accessRequests.requester, user.id),
            eq(accessRequests.status, "open"),
          ),
        )
        .returning();
      if (!r) throw notFound();
      await record("access_request.cancelled", "Cancelled request for " + r.name, {
        actor: user,
        personId,
        target: { type: "access_request", id: r.id },
      });
      return c.json({ message: "Cancelled request." });
    }
    checkDate(input.until);
    const [g] = await q().select().from(accessGroups).where(eq(accessGroups.id, input.groupId)).for("share");
    if (!g?.requestable) throw notFound();
    if (held.some((m) => m.id === g.id)) throw conflict("You already have this group.");
    const [r] = await q()
      .insert(accessRequests)
      .values({ requester: user.id, personId, name: g.name, version: g.version, ...input })
      .onConflictDoNothing()
      .returning();
    if (!r) throw conflict("You have already requested this group.");
    await record("access_request.created", "Requested " + g.name, {
      actor: user,
      personId,
      target: { type: "access_request", id: r.id },
      details: { until: input.until },
    });
    return c.json({ message: "Request submitted." }, 201);
  });
});
export default router;
