import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdapterError } from "../adapters/base";
import { overrideConfigForTests } from "../config";
import { getDb } from "../db/client";
import { accounts, auditEvents, personTeams, providerGroups, teamGroups, teams } from "../db/schema";
import { STORE } from "../test/fake-adapter";
import {
  makeConnection,
  makeGroups,
  makePerson,
  makeProfile,
  makeTeam,
  makeUser,
  useEngineFixtures,
} from "../test/fixtures";
import { request, signInWithTestHeader } from "../test/helpers";
import { operator } from "./audit";
import { entitledAccess } from "./policy";
import { readConnection } from "./sync";
import { takeMembersFromGroups, teamIdsOf } from "./teams";

/** Teams made from groups, several teams per person, and taking the starting members. */

useEngineFixtures();
let stopTestHeader: () => void;
beforeAll(() => {
  stopTestHeader = signInWithTestHeader();
});
afterAll(() => stopTestHeader());

/** The fake app's groups below /teams: Design (with a subgroup UX) and Sales. */
function teamGroupsInStore() {
  STORE.groups.set("g-design", "Design");
  STORE.groupPaths.set("g-design", "/teams/Design");
  STORE.groups.set("g-ux", "UX");
  STORE.groupPaths.set("g-ux", "/teams/Design/UX");
  STORE.groups.set("g-sales", "Sales");
  STORE.groupPaths.set("g-sales", "/teams/Sales");
}

async function allTeams() {
  return getDb().select().from(teams).orderBy(asc(teams.name));
}

async function groupId(externalId: string): Promise<number> {
  const [group] = await getDb()
    .select()
    .from(providerGroups)
    .where(eq(providerGroups.externalId, externalId));
  return group!.id;
}

describe("teams from groups", () => {
  it("makes a team of each group directly below the Teams path", async () => {
    teamGroupsInStore();
    const connection = await makeConnection({ settings: { team_root: "/teams" } });
    const actor = operator(`cli settings import-groups connections --id ${connection.id}`);
    const run = await readConnection(connection, "groups", actor);
    expect(run.status).toBe("succeeded");
    const events = await getDb().select().from(auditEvents).where(eq(auditEvents.action, "team.saved"));
    expect(events).toHaveLength(2);
    for (const event of events)
      expect(event).toMatchObject({ actorLabel: "operator", details: { command: actor.command } });
    expect(run.summary).toMatchObject({ teams: { created: 2, renamed: 0, linked: 0, conflicts: [] } });
    const made = await allTeams();
    expect(made.map((team) => team.name)).toEqual(["Design", "Sales"]);
    expect(made[0]!.sourceGroupId).toBe(await groupId("g-design"));
    const links = await getDb().select().from(teamGroups).where(eq(teamGroups.teamId, made[0]!.id));
    expect(links.map((link) => link.providerGroupId)).toEqual([await groupId("g-design")]);
  });

  it("links a team made by hand with the group's name, renames with the group, never deletes", async () => {
    teamGroupsInStore();
    const connection = await makeConnection({ settings: { team_root: "/teams" } });
    const byHand = await makeTeam([], "Design");
    await readConnection(connection, "groups");
    const [linked] = await getDb().select().from(teams).where(eq(teams.id, byHand.id));
    expect(linked!.sourceGroupId).toBe(await groupId("g-design"));

    STORE.groups.set("g-design", "Product Design");
    STORE.groupPaths.set("g-design", "/teams/Product Design");
    STORE.groups.delete("g-sales");
    const run = await readConnection(connection, "groups");
    expect(run.summary).toMatchObject({ teams: { created: 0, renamed: 1, linked: 0 } });
    expect((await allTeams()).map((team) => team.name)).toEqual(["Product Design", "Sales"]);
    const events = await getDb().select().from(auditEvents).where(eq(auditEvents.action, "team.saved"));
    expect(events.map((event) => event.summary)).toContain(
      "Renamed team Design to Product Design, as its group",
    );
  });

  it("makes no teams without the setting", async () => {
    teamGroupsInStore();
    const run = await readConnection(await makeConnection(), "groups");
    expect(run.summary).not.toHaveProperty("teams");
    expect(await allTeams()).toEqual([]);
  });

  it("makes the teams in read-only mode too: they are this app's own records", async () => {
    overrideConfigForTests({ READ_ONLY: true });
    teamGroupsInStore();
    const run = await readConnection(await makeConnection({ settings: { team_root: "/teams" } }), "groups");
    expect(run.status).toBe("succeeded");
    expect((await allTeams()).map((team) => team.name)).toEqual(["Design", "Sales"]);
  });

  it("refuses renaming a team made from a group", async () => {
    teamGroupsInStore();
    await readConnection(await makeConnection({ settings: { team_root: "/teams" } }), "groups");
    const [design] = await getDb().select().from(teams).where(eq(teams.name, "Design"));
    const response = await request("PUT", `/api/v1/teams/${design!.id}`, {
      user: await makeUser("admin"),
      body: { name: "Studio", description: "", groupIds: [] },
    });
    expect(response.status).toBe(422);
    expect(response.body.error.fields.name).toContain("Rename the group there");
    const links = await getDb().select().from(teamGroups).where(eq(teamGroups.teamId, design!.id));
    expect(links.map((link) => link.providerGroupId)).toEqual([await groupId("g-design")]);
  });
});

describe("several teams", () => {
  it("grants the groups of every team the person is in", async () => {
    const connection = await makeConnection();
    const groups = await makeGroups(connection);
    const profile = await makeProfile(connection, [groups["g-staff"]!]);
    const engineering = await makeTeam([groups["g-eng"]!]);
    const operations = await makeTeam([groups["g-ops"]!], "Operations");
    const person = await makePerson({ accessProfileId: profile.id, teamId: engineering.id });
    await getDb().insert(personTeams).values({ personId: person.id, teamId: operations.id });
    const grant = (await entitledAccess(person)).get(connection.id)!;
    expect([...grant.groups.values()].map((group) => group.externalId).sort()).toEqual([
      "g-eng",
      "g-ops",
      "g-staff",
    ]);
  });

  it("lets an approver add a person to a team", async () => {
    const team = await makeTeam([], "Research");
    const other = await makeTeam([], "Design");
    const person = await makePerson({ teamId: other.id });
    const url = `/api/v1/people/${person.id}/teams`;
    expect(
      (await request("POST", url, { user: await makeUser("viewer"), body: { teamId: team.id } })).status,
    ).toBe(403);
    const response = await request("POST", url, {
      user: await makeUser("approver"),
      body: { teamId: team.id },
    });
    expect(response.status).toBe(200);
    expect((await teamIdsOf(person.id)).sort()).toEqual([team.id, other.id].sort());
  });
});

describe("taking members from groups", () => {
  const TAKE = operator("cli teams take-members");
  async function setUp() {
    teamGroupsInStore();
    const connection = await makeConnection({ settings: { team_root: "/teams" } });
    await readConnection(connection, "groups");
    STORE.accounts.set("u-ada", {
      username: "ada",
      email: "ada@example.invalid",
      active: true,
      groups: new Set(["g-design", "g-sales", "g-ux"]),
    });
    const ada = await makePerson({ status: "active" });
    await getDb()
      .insert(accounts)
      .values({ connectionId: connection.id, personId: ada.id, externalId: "u-ada", status: "active" });
    return { connection, ada };
  }

  it("puts people in the teams of the groups their account is in, adding only", async () => {
    const { ada } = await setUp();
    const research = await makeTeam([], "Research");
    await getDb().insert(personTeams).values({ personId: ada.id, teamId: research.id });
    overrideConfigForTests({ READ_ONLY: true });
    const summary = await takeMembersFromGroups(TAKE);
    expect(summary).toEqual({
      teams: 2,
      accounts: 1,
      added: [
        { team: "Design", people: 1 },
        { team: "Sales", people: 1 },
      ],
      failed: [],
    });
    // Design and Sales added, Research kept; no team for the deeper group UX.
    const all = (await allTeams()).map((team) => team.id);
    expect((await teamIdsOf(ada.id)).sort()).toEqual(all.sort());
    expect(STORE.accounts.get("u-ada")!.groups).toEqual(new Set(["g-design", "g-sales", "g-ux"]));

    const again = await takeMembersFromGroups(TAKE);
    expect(again.added).toEqual([]);
  });

  it("reports accounts whose groups cannot be read", async () => {
    await setUp();
    STORE.failGroupReadWith = new AdapterError("Fake app answered 403.");
    const summary = await takeMembersFromGroups(TAKE);
    expect(summary.accounts).toBe(0);
    expect(summary.failed).toEqual([{ connection: "Fake app", error: "Fake app answered 403." }]);
  });
});
