import { afterAll, beforeAll, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  makeConnection,
  makeGroups,
  makePerson,
  makeProfile,
  makeTeam,
  makeUser,
  standardSetup,
  useEngineFixtures,
} from "../test/fixtures";
import { request, signInWithTestHeader } from "../test/helpers";
import {
  accounts,
  accessGroups,
  accessRequests,
  accessSources,
  jobs,
  people,
  personTeams,
  tasks,
  workflows,
} from "../db/schema";
import { q } from "../db/tx";
import { claimNextJob, completeTask, runJob } from "../engine/jobs";
import { startWorkflow } from "../engine/lifecycle";
import { expireAccess } from "../engine/schedule";
import { drift } from "../engine/sync";
import { addDays, today } from "../core/time";
import { signIns } from "../engine/access-groups";
import { config, overrideConfigForTests } from "../config";

useEngineFixtures();
let stop: () => void;
beforeAll(() => {
  stop = signInWithTestHeader();
});
afterAll(() => stop());
const group = {
  name: "Editors",
  description: "Edit articles",
  profiles: [],
  teams: [],
  members: [],
  requestable: true,
  apps: [],
  accounts: [],
};
const url = "/api/v1/access-groups";
const mine = "/api/v1/my-access";

it("reviews team access to a new app, refuses stale confirmation and applies only reviewed changes", async () => {
  const user = await makeUser("admin");
  const conn = await makeConnection();
  const roles = await makeGroups(conn);
  const team = await makeTeam([roles["g-eng"]!]);
  const person = await makePerson({ status: "active", teamId: team.id });
  const body = {
    group: {
      ...group,
      teams: [team.id],
      accounts: [{ connectionId: conn.id, groupIds: [roles["g-staff"]!.id] }],
    },
  };
  const first = await request("POST", url, { user, body });
  expect(first.status, first.text).toBe(409);
  expect(first.body.error.changes[0].after).toContain("Fake app · Engineering · Staff");
  expect(await q().select().from(accessGroups)).toHaveLength(0);
  expect(await q().select().from(jobs)).toHaveLength(0);
  await makePerson({
    status: "active",
    teamId: team.id,
    firstName: "Grace",
    workEmail: "grace@example.invalid",
  });
  const second = await request("POST", url + "?review=" + first.body.error.review, { user, body });
  expect(second.status).toBe(409);
  expect(second.body.error.changes).toHaveLength(2);
  const confirmed = await request("POST", url + "?review=" + second.body.error.review, { user, body });
  expect(confirmed.status, confirmed.text).toBe(200);
  expect((await drift(conn)).missing_access).toHaveLength(2);
  expect((await q().select().from(jobs)).map((j) => j.groups)).toEqual([
    ["g-eng", "g-staff"],
    ["g-eng", "g-staff"],
  ]);
  await runJob((await claimNextJob())!);
  expect((await q().select().from(accounts))[0]?.personId).toBe(person.id);
  const detail = await request("GET", "/api/v1/people/" + person.id, { user });
  expect(detail.body.accessRows[0].grant.sources).toEqual(["Editors (Team · Engineering)"]);
  expect(detail.body.accessRows[0].account.groups).toContain("Staff");
});
it("previews existing profile and team edits before committing them", async () => {
  const { person, profile, team, groups } = await standardSetup();
  const user = await makeUser("admin");
  await q().update(people).set({ status: "active" }).where(eq(people.id, person.id));
  for (const [path, body] of [
    ["teams/" + team.id, { name: team.name, description: "", groupIds: [groups["g-ops"]!.id] }],
    ["profiles/" + profile.id, { name: profile.name, description: "", defaultFor: [], grants: [] }],
  ] as const) {
    const first = await request("PUT", "/api/v1/" + path, { user, body });
    expect(first.status, first.text).toBe(409);
    expect(first.body.error.changes).toHaveLength(1);
    expect(
      (await request("PUT", "/api/v1/" + path + "?review=" + first.body.error.review, { user, body })).status,
    ).toBe(200);
  }
  expect((await q().select().from(jobs).where(eq(jobs.status, "queued")))[0]?.action).toBe("disable_account");
});
it("requests only published groups, blocks self-approval and expires manual access", async () => {
  const person = await makePerson({ status: "active" });
  const user = await makeUser("approver", person.workEmail!, { personId: person.id });
  const admin = await makeUser("admin");
  const conn = await makeConnection({ mode: "manual" });
  const created = await request("POST", url, {
    user: admin,
    body: { group: { ...group, accounts: [{ connectionId: conn.id, groupIds: [] }] } },
  });
  expect(created.status, created.text).toBe(200);
  const catalog = await request("GET", mine, { user });
  expect(catalog.body.options[0].permissions).toEqual(["Fake app"]);
  expect(catalog.text).not.toContain(admin.email);
  const body = { groupId: created.body.id, reason: "Publish", until: today() };
  expect((await request("POST", mine, { user, body: { ...body, groupId: 999 } })).status).toBe(404);
  expect((await request("POST", mine, { user, body })).status).toBe(201);
  expect((await request("POST", mine, { user, body })).status).toBe(409);
  const path = "/api/v1/access-requests/" + (await request("GET", mine, { user })).body.requests[0].id;
  const [row] = (await request("GET", "/api/v1/access-requests", { user: admin })).body;
  const decision = { allow: true, note: "Reviewed", review: row.review };
  expect((await request("POST", path, { user, body: decision })).status).toBe(403);
  const approved = await request("POST", path, { user: admin, body: decision });
  expect(approved.status, approved.text).toBe(200);
  expect((await request("POST", path, { user: admin, body: decision })).status).toBe(409);
  expect((await request("GET", mine, { user })).body.memberships[0]).toContain("Editors");
  await q()
    .update(accessSources)
    .set({ until: addDays(today(), -1) });
  await expireAccess();
  expect(await q().select().from(accessSources)).toHaveLength(0);
  expect(await q().select().from(tasks).where(eq(tasks.status, "open"))).toHaveLength(1);
  expect((await q().select().from(jobs).where(eq(jobs.status, "manual")))[0]?.action).toBe("disable_account");
});
it("ends requests and direct memberships on offboarding, including turned-off connections", async () => {
  const p = await makePerson({ status: "active" });
  const user = await makeUser("viewer", p.workEmail!, { personId: p.id });
  const admin = await makeUser("admin");
  const conn = await makeConnection({ enabled: false });
  const body = { group: { ...group, accounts: [{ connectionId: conn.id, groupIds: [] }] } };
  const created = await request("POST", url, { user: admin, body });
  await request("POST", mine, { user, body: { groupId: created.body.id, reason: "Help", until: null } });
  await q().insert(accessSources).values({ personId: p.id, groupId: created.body.id });
  await startWorkflow(p.id, "offboarding", { actor: admin });
  expect((await q().select().from(accessRequests))[0]?.status).toBe("cancelled");
  expect(await q().select().from(accessSources)).toHaveLength(0);
  expect((await q().select().from(jobs))[0]).toMatchObject({ status: "manual", action: "disable_account" });
  expect((await request("GET", mine, { user })).status).toBe(401);
});
it("resolves ZITADEL sign-in rules only after migration, revokes on team change and fences recovery", async () => {
  const person = await makePerson({ status: "active" });
  const user = await makeUser("viewer", person.workEmail!, { personId: person.id, oidcSubject: "22" });
  const team = await makeTeam([]);
  const [g] = await q()
    .insert(accessGroups)
    .values({ ...group, apps: [{ app: "crm", groups: ["crm-staff"] }] })
    .returning();
  await q().insert(accessSources).values({ groupId: g!.id, teamId: team.id });
  await q().insert(personTeams).values({ teamId: team.id, personId: person.id });
  await q().execute(
    sql`CREATE TABLE bundled_accounts(user_id bigint,subject text);CREATE TABLE bundled_access(subject text,version text,issuer text,client text);CREATE TABLE bundled_clients(app text,client text);CREATE TABLE bundled_assignments(subject text,app text,groups text[],version bigint);CREATE TABLE bundled_revocations(subject text);`,
  );
  const previous = config().IAM_BUNDLED;
  try {
    overrideConfigForTests({ IAM_BUNDLED: true });
    await q().execute(sql`INSERT INTO bundled_accounts VALUES (${user.id},'22')`);
    await q().execute(
      sql`INSERT INTO bundled_access VALUES ('22','1:0',${config().oidcIssuer},${config().OIDC_CLIENT_ID})`,
    );
    await q().execute(sql`INSERT INTO bundled_clients VALUES ('crm','123')`);
    expect(await signIns()).toEqual([]);
    await q().execute(sql`INSERT INTO iam_managed_app VALUES ('crm','123')`);
    expect(await signIns()).toEqual([{ app: "crm", personId: person.id, groups: ["crm-staff"] }]);
    await q().delete(personTeams);
    expect(await signIns()).toEqual([]);
    await q().insert(accessSources).values({ groupId: g!.id, personId: person.id });
    expect(await signIns()).toHaveLength(1);
    await q().execute(sql`INSERT INTO bundled_revocations VALUES ('22')`);
    expect(await signIns()).toEqual([]);
  } finally {
    overrideConfigForTests({ IAM_BUNDLED: previous });
    await q().execute(
      sql`DROP TABLE bundled_accounts,bundled_access,bundled_clients,bundled_assignments,bundled_revocations`,
    );
  }
});

it("keeps unrelated manual tasks in their original workflow and preserves overlapping access", async () => {
  const { person, connection } = await standardSetup();
  const admin = await makeUser("admin");
  await q().update(people).set({ status: "active" }).where(eq(people.id, person.id));
  const extra = await makeConnection({ mode: "manual", name: "Design" });
  const workflow = await startWorkflow(person.id, "access_update", { actor: admin });
  const [first] = await q().select().from(jobs).where(eq(jobs.workflowId, workflow.id));
  const body = {
    group: {
      ...group,
      members: [{ personId: person.id, until: today() }],
      accounts: [
        { connectionId: extra.id, groupIds: [] },
        { connectionId: connection.id, groupIds: [] },
      ],
    },
  };
  const preview = await request("POST", url, { user: admin, body });
  expect(preview.body.error.changes[0].apply).toEqual(["Update Design"]);
  const saved = await request("POST", url + "?review=" + preview.body.error.review, { user: admin, body });
  expect(saved.status, saved.text).toBe(200);
  expect((await q().select().from(jobs).where(eq(jobs.id, first!.id)))[0]?.status).toBe("queued");
  const [task] = await q().select().from(tasks).where(eq(tasks.status, "open"));
  expect(task).toBeDefined();
  const next = await makeConnection({ name: "Documents" });
  await startWorkflow(person.id, "access_update", { actor: admin, connections: [next.id] });
  expect((await q().select().from(tasks).where(eq(tasks.id, task!.id)))[0]?.status).toBe("open");
  await q()
    .update(accessSources)
    .set({ until: addDays(today(), -1) });
  await expireAccess();
  const changes = await q().select().from(jobs).where(eq(jobs.connectionId, connection.id));
  expect(changes.every((job) => job.action === "ensure_account")).toBe(true);
});

it("closes pending requests when their permissions change and rejects privileged bundled labels", async () => {
  const person = await makePerson({ status: "active" });
  const user = await makeUser("viewer", person.workEmail!, { personId: person.id });
  const admin = await makeUser("admin");
  const conn = await makeConnection();
  const roles = await makeGroups(conn);
  const body = { group: { ...group, accounts: [{ connectionId: conn.id, groupIds: [] }] } };
  const saved = await request("POST", url, { user: admin, body });
  const result = await request("POST", mine, {
    user,
    body: { groupId: saved.body.id, reason: "Help", until: null },
  });
  expect(result.status).toBe(201);
  const [previous] = (await request("GET", url, { user: admin })).body.groups;
  const revised = {
    id: previous.id,
    version: previous.version,
    group: { ...body.group, accounts: [{ connectionId: conn.id, groupIds: [roles["g-staff"]!.id] }] },
  };
  expect((await request("POST", url, { user: admin, body: revised })).status).toBe(200);
  const [closed] = (await request("GET", mine, { user })).body.requests;
  expect(closed.status).toBe("cancelled");
  expect(
    (
      await request("POST", "/api/v1/access-requests/" + closed.id, {
        user: admin,
        body: { allow: true, note: "" },
      })
    ).status,
  ).toBe(409);
  const privileged = { group: { ...group, apps: [{ app: "crm", groups: ["crm-admins"] }] } };
  expect((await request("POST", url, { user: admin, body: privileged })).status).toBe(422);
});

it("updates just the reviewed connection inside an ongoing onboarding", async () => {
  const admin = await makeUser("admin");
  const original = await makeConnection({ mode: "manual" });
  const profile = await makeProfile(original, []);
  const person = await makePerson({ accessProfileId: profile.id });
  const onboarding = await startWorkflow(person.id, "onboarding", { actor: admin });
  const [task] = await q().select().from(tasks).where(eq(tasks.status, "open"));
  const extra = await makeConnection({ name: "New app" });
  const body = {
    group: { ...group, profiles: [profile.id], accounts: [{ connectionId: extra.id, groupIds: [] }] },
  };
  const preview = await request("POST", url, { user: admin, body });
  expect(preview.body.error.changes[0].apply).toEqual(["Update New app"]);
  const saved = await request("POST", url + "?review=" + preview.body.error.review, { user: admin, body });
  expect(saved.status, saved.text).toBe(200);
  expect((await q().select().from(tasks).where(eq(tasks.id, task!.id)))[0]?.status).toBe("open");
  expect(await q().select().from(workflows)).toMatchObject([
    { id: onboarding.id, desired: { [extra.id]: { connection: "New app" } } },
  ]);
  expect((await q().select().from(jobs)).map((j) => j.workflowId)).toEqual([onboarding.id, onboarding.id]);
  await runJob((await claimNextJob())!);
  expect((await q().select().from(people))[0]?.status).toBe("onboarding");
  await completeTask(task!.id, { actor: admin });
  expect((await q().select().from(people))[0]?.status).toBe("active");
});

it("shows newly activated team permissions and refuses a stale approval", async () => {
  const conn = await makeConnection();
  const roles = await makeGroups(conn);
  const team = await makeTeam([roles["g-eng"]!]);
  const person = await makePerson({ status: "active", teamId: team.id });
  const user = await makeUser("viewer", person.workEmail!, { personId: person.id });
  const admin = await makeUser("admin");
  const saved = await request("POST", url, {
    user: admin,
    body: { group: { ...group, accounts: [{ connectionId: conn.id, groupIds: [roles["g-staff"]!.id] }] } },
  });
  const catalog = await request("GET", mine, { user });
  expect(catalog.body.options[0].permissions).toEqual(["Fake app · Staff · Engineering (team)"]);
  await request("POST", mine, { user, body: { groupId: saved.body.id, reason: "Help", until: null } });
  const requests = "/api/v1/access-requests";
  const [row] = (await request("GET", requests, { user: admin })).body;
  expect(row.permissions).toEqual(catalog.body.options[0].permissions);
  const approve = (review: string) =>
    request("POST", requests + "/" + row.id, { user: admin, body: { allow: true, note: "", review } });
  const another = await makeTeam([roles["g-ops"]!], "Operations");
  await q().insert(personTeams).values({ personId: person.id, teamId: another.id });
  expect((await approve(row.review)).status).toBe(409);
  expect(await q().select().from(jobs)).toHaveLength(0);
  const [fresh] = (await request("GET", requests, { user: admin })).body;
  expect(fresh.permissions).toEqual(["Fake app · Staff · Engineering (team) · Operations (team)"]);
  expect((await approve(fresh.review)).status).toBe(200);
  expect((await q().select().from(jobs))[0]?.groups).toEqual(["g-eng", "g-ops", "g-staff"]);
});
