import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { directoryFingerprint } from "../auth/policy";
import { config, overrideConfigForTests } from "../config";
import { today } from "../core/time";
import { getDb } from "../db/client";
import {
  accessProfiles,
  connections,
  identityRequests,
  jobs,
  people,
  personTeams,
  profileGrants,
  providerGroups,
  staffRevisions,
  type AccessProfile,
  type Connection,
  type Person,
  type ProviderGroup,
  type Team,
  type User,
} from "../db/schema";
import {
  makeConnection,
  makePerson,
  makeProfile,
  makeTeam,
  makeUser,
  useEngineFixtures,
} from "../test/fixtures";
import { request, signInWithTestHeader } from "../test/helpers";
import { startWorkflow } from "./lifecycle";
import { startDueOnboarding } from "./schedule";

/**
 * Groups mode: a group of the sign-in provider gives a role in this app, so
 * nobody below that role hands it out through a team or a profile.
 */

const FORM = {
  firstName: "Grace",
  lastName: "Hopper",
  workEmail: "grace@example.invalid",
  personalEmail: "",
  username: "",
  jobTitle: "",
  personType: "employee",
  teamIds: [] as number[],
  managerId: null,
  accessProfileId: null as number | null,
  startDate: null as string | null,
  endDate: null,
  notes: "",
};

describe("groups that give a role in this app", () => {
  useEngineFixtures();
  let restore: () => void;
  const { adminGroups, approverGroups } = config();
  beforeAll(() => {
    restore = signInWithTestHeader();
  });
  afterAll(() => {
    restore();
    overrideConfigForTests({ adminGroups, approverGroups });
  });

  let keycloak: Connection;
  let admins: ProviderGroup;
  let staff: AccessProfile;
  let team: Team;
  let approver: User;
  let admin: User;

  const group = async (connection: Connection, path: string) =>
    (
      await getDb()
        .insert(providerGroups)
        .values({ connectionId: connection.id, externalId: path, name: path.split("/").pop()!, path })
        .returning()
    )[0]!;

  async function signInMode(mode: "groups" | "local") {
    await getDb().delete(staffRevisions);
    await getDb()
      .insert(staffRevisions)
      .values({
        policy: {
          issuer: config().oidcIssuerConfigured,
          clientId: config().OIDC_CLIENT_ID,
          mode,
          maxAgeSeconds: 600,
          directory: mode === "groups" ? directoryFingerprint() : null,
        },
        links: [],
      });
  }

  beforeEach(async () => {
    overrideConfigForTests({ adminGroups: ["/iam/admins"], approverGroups: ["/iam/approvers"] });
    await signInMode("groups");
    // An internal address: the realm is the one this app signs in with.
    keycloak = await makeConnection({
      adapter: "keycloak",
      name: "Keycloak",
      settings: { base_url: "http://keycloak:8080", realm: "iam" },
    });
    admins = await group(keycloak, "/iam/admins");
    staff = await makeProfile(keycloak, []);
    team = await makeTeam([admins], "IAM admins");
    approver = await makeUser("approver");
    admin = await makeUser("admin");
  });

  it("does not grant a dormant team admin role through an ordinary group account", async () => {
    const p = await makePerson({ status: "active", teamId: team.id });
    const group = {
      name: "Ordinary",
      description: "",
      profiles: [],
      teams: [team.id],
      members: [],
      requestable: true,
      apps: [],
      accounts: [{ connectionId: keycloak.id, groupIds: [admins.id] }],
    };
    const path = "/api/v1/access-groups";
    expect((await request("POST", path, { user: admin, body: { group } })).status).toBe(403);
    const body = { group: { ...group, accounts: [{ connectionId: keycloak.id, groupIds: [] }] } };
    const review = await request("POST", path, { user: admin, body });
    expect(review.status, review.text).toBe(409);
    const saved = await request("POST", path + "?review=" + review.body.error.review, { user: admin, body });
    expect(saved.status, saved.text).toBe(200);
    expect((await getDb().select().from(jobs).where(eq(jobs.personId, p.id)))[0]?.groups).toEqual([]);
  });

  const create = (user: User, changes: Partial<typeof FORM>) =>
    request("POST", "/api/v1/people", { user, body: { ...FORM, ...changes } });
  const edit = (user: User, person: Person, changes: Partial<typeof FORM>) =>
    request("PUT", `/api/v1/people/${person.id}`, {
      user,
      body: { ...FORM, workEmail: person.workEmail ?? "", accessProfileId: staff.id, ...changes },
    });
  const grace = (values: Partial<Person> = {}) =>
    makePerson({
      firstName: "Grace",
      lastName: "Hopper",
      workEmail: "grace@example.invalid",
      personalEmail: "",
      accessProfileId: staff.id,
      ...values,
    });
  const TEAM_REFUSED =
    "Only an admin can assign the team IAM admins: it gives the group /iam/admins, whose members " +
    "are admins of this app.";

  it("are not handed out by an approver who assigns the team", async () => {
    const created = await create(approver, { teamIds: [team.id] });
    expect([created.status, created.body.error.fields]).toEqual([422, { teamIds: TEAM_REFUSED }]);
    expect(await getDb().select().from(people)).toEqual([]);

    const person = await grace();
    const edited = await edit(approver, person, { teamIds: [team.id] });
    expect([edited.status, edited.body.error.fields]).toEqual([422, { teamIds: TEAM_REFUSED }]);
    const added = await request("POST", `/api/v1/people/${person.id}/teams`, {
      user: approver,
      body: { teamId: team.id },
    });
    expect([added.status, added.body.error.message]).toEqual([403, TEAM_REFUSED]);
    expect(await getDb().select().from(personTeams)).toEqual([]);

    // An admin may, on purpose; then an approver still edits the rest.
    expect((await edit(admin, person, { teamIds: [team.id] })).status).toBe(200);
    expect((await edit(approver, person, { teamIds: [team.id], jobTitle: "Analyst" })).status).toBe(200);
    expect((await edit(approver, person, { teamIds: [] })).status).toBe(200);
  });

  it("are not handed out by an approver who assigns a profile, also as the default", async () => {
    const lead = await makeProfile(keycloak, [admins], { name: "Lead", defaultFor: ["freelancer"] });
    const refused = (error: { fields: Record<string, string> }) =>
      expect(error.fields).toEqual({
        accessProfileId: expect.stringMatching(/^Only an admin can assign the access profile Lead here: /),
      });
    refused((await create(approver, { accessProfileId: lead.id })).body.error);
    refused((await create(approver, { personType: "freelancer" })).body.error);
    const person = await grace();
    refused((await edit(approver, person, { accessProfileId: lead.id })).body.error);
    expect((await create(admin, { workEmail: "", accessProfileId: lead.id })).status).toBe(201);
    expect((await create(approver, { workEmail: "", accessProfileId: staff.id })).status).toBe(201);
  });

  it("are not handed out by an approver who approves an identity request", async () => {
    const [received] = await getDb()
      .insert(identityRequests)
      .values({ externalId: "r1", firstName: "Grace", lastName: "Hopper", personType: "employee" } as never)
      .returning();
    const approve = (user: User) =>
      request("POST", `/api/v1/identity-requests/${received!.id}/approve`, {
        user,
        body: { ...FORM, teamIds: [team.id] },
      });
    expect((await approve(approver)).body.error.fields).toEqual({ teamIds: TEAM_REFUSED });
    const [open] = await getDb().select().from(identityRequests);
    expect(open!.status).toBe("open");
    expect((await approve(admin)).status).toBe(200);
  });

  it("are not applied by a workflow an approver starts, only by an admin's or the schedule", async () => {
    const person = await grace({ startDate: today() });
    await getDb().insert(personTeams).values({ personId: person.id, teamId: team.id });
    await expect(startWorkflow(person.id, "onboarding", { actor: approver })).rejects.toThrow(
      "Only an admin can start the onboarding of Grace Hopper: it gives them the group /iam/admins, " +
        "whose members are admins of this app.",
    );
    expect(await getDb().select().from(jobs)).toEqual([]);
    const [planned] = await getDb().select().from(people).where(eq(people.id, person.id));
    expect(planned!.status).toBe("planned");

    expect(await startDueOnboarding()).toHaveLength(1);
    const [job] = await getDb().select().from(jobs);
    expect(job!.groups).toEqual(["/iam/admins"]);
    await startWorkflow(person.id, "access_update", { actor: admin });
    await expect(startWorkflow(person.id, "access_update", { actor: approver })).rejects.toThrow(
      "Only an admin can start",
    );
    // Offboarding takes the group away.
    expect((await startWorkflow(person.id, "offboarding", { actor: approver })).kind).toBe("offboarding");
  });

  it("do not reach someone through a detour the schedule would apply", async () => {
    // The connection is off, and the last import missed the group: both can come back.
    await getDb().update(providerGroups).set({ missing: true }).where(eq(providerGroups.id, admins.id));
    await getDb().update(connections).set({ enabled: false }).where(eq(connections.id, keycloak.id));
    expect((await create(approver, { teamIds: [team.id] })).body.error.fields).toEqual({
      teamIds: TEAM_REFUSED,
    });
    // The team's group applies only once the profile gives an account there.
    const [none] = await getDb().insert(accessProfiles).values({ name: "None", defaultFor: [] }).returning();
    const person = await grace({ accessProfileId: none!.id });
    await getDb().insert(personTeams).values({ personId: person.id, teamId: team.id });
    const kept = { teamIds: [team.id], accessProfileId: none!.id };
    const profile = await edit(approver, person, { ...kept, accessProfileId: staff.id });
    expect(Object.keys(profile.body.error.fields)).toEqual(["accessProfileId"]);
    // Nor may what an admin assigned end at another account.
    for (const [field, value] of [
      ["workEmail", "someone@example.invalid"],
      ["personalEmail", "someone@personal.example.invalid"],
      ["username", "someone"],
    ]) {
      const moved = await edit(approver, person, { ...kept, [field!]: value });
      expect(Object.keys(moved.body.error.fields), field).toEqual([field]);
    }
    expect((await edit(approver, person, { ...kept, jobTitle: "Analyst" })).status).toBe(200);
    expect((await edit(admin, person, { ...kept, accessProfileId: staff.id })).status).toBe(200);
  });

  it("match as at sign-in, only above the actor's role and at the sign-in provider", async () => {
    const assign = async (assigned: Team) =>
      (await create(approver, { workEmail: "", teamIds: [assigned.id] })).status;
    expect(await assign(await makeTeam([await group(keycloak, "/iam/approvers")], "Approvers"))).toBe(201);
    expect(await assign(await makeTeam([await group(keycloak, "/wiki/editors")], "Editors"))).toBe(201);
    // A name without a path: the provider may send names instead of paths.
    const leads = await makeTeam([await group(keycloak, "/leads")], "Leads");
    expect(await assign(leads)).toBe(201);
    overrideConfigForTests({ adminGroups: ["leads"] });
    await signInMode("groups");
    expect(await assign(leads)).toBe(422);
    overrideConfigForTests({ adminGroups: ["/iam/admins"] });
    await signInMode("groups");

    const other = await makeConnection({
      adapter: "keycloak",
      name: "Another realm",
      settings: { base_url: "https://sso.example.invalid", realm: "partners" },
    });
    await getDb().insert(profileGrants).values({ profileId: staff.id, connectionId: other.id });
    const elsewhere = await makeTeam([await group(other, "/iam/admins")], "Elsewhere");
    expect(await assign(elsewhere)).toBe(201);
    const [person] = await getDb().select().from(personTeams).where(eq(personTeams.teamId, elsewhere.id));
    expect((await startWorkflow(person!.personId, "onboarding", { actor: approver })).kind).toBe(
      "onboarding",
    );

    // Local roles: no group gives one.
    await signInMode("local");
    expect(await assign(team)).toBe(201);
  });
});
