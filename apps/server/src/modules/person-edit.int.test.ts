import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PersonDetail } from "@iam/shared/api/iam";
import { getDb } from "../db/client";
import { auditEvents, people } from "../db/schema";
import { addToTeam, teamIdsOf } from "../engine/teams";
import { makePerson, makeTeam, makeUser, standardSetup, useEngineFixtures } from "../test/fixtures";
import { request, signInWithTestHeader } from "../test/helpers";

async function openForm() {
  const { person } = await standardSetup();
  const user = await makeUser("approver");
  const path = "/api/v1/people/" + person.id;
  const response = await request("GET", path, { user });
  expect(response.status).toBe(200);
  const detail: PersonDetail = response.body;
  const body = {
    ...detail,
    teamIds: detail.teams.map((team) => team.id),
    accessProfileId: detail.accessProfile?.id ?? null,
    managerId: detail.manager?.id ?? null,
    jobTitle: "New title",
  };
  return { person, user, path, body };
}

describe("person edit conflicts", () => {
  useEngineFixtures();
  let stop: () => void;
  beforeAll(() => {
    stop = signInWithTestHeader();
  });
  afterAll(() => stop());

  it.each(["notes", "managerId", "accessProfileId", "endDate", "teamIds"])(
    "preserves a concurrent change to %s and rejects the whole stale edit",
    async (field) => {
      const { person, user, path, body } = await openForm();
      if (field === "teamIds") {
        await addToTeam(person.id, (await makeTeam([], "Support")).id);
      } else {
        const value =
          field === "managerId"
            ? (await makePerson({ workEmail: null })).id
            : field === "accessProfileId"
              ? null
              : field === "endDate"
                ? "2030-01-01"
                : "Changed separately";
        await getDb()
          .update(people)
          .set({ [field]: value })
          .where(eq(people.id, person.id));
      }
      const before = await getDb().select().from(people);
      const teamsBefore = await teamIdsOf(person.id);
      const result = await request("PUT", path, { user, body });
      expect(result.status).toBe(409);
      expect(result.body.error.message).toMatch(/reload/);
      expect(await getDb().select().from(people)).toEqual(before);
      expect(await teamIdsOf(person.id)).toEqual(teamsBefore);
      expect(
        await getDb().select().from(auditEvents).where(eq(auditEvents.action, "person.updated")),
      ).toEqual([]);
    },
  );

  it("permits a workflow status change and leaves it intact", async () => {
    const { person, user, path, body } = await openForm();
    expect(body.editVersion).toBeTruthy();
    await getDb().update(people).set({ status: "active" }).where(eq(people.id, person.id));
    expect((await request("PUT", path, { user, body })).status).toBe(200);
    expect(await getDb().select().from(people)).toMatchObject([{ status: "active", jobTitle: "New title" }]);
  });

  it("keeps accepting older clients without a version", async () => {
    const { user, path, body } = await openForm();
    delete body.editVersion;
    expect((await request("PUT", path, { user, body })).status).toBe(200);
  });
});
