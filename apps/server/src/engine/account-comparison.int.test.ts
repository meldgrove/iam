import { asc, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { disableResult, ensureResult, externalAccount } from "../adapters/base";
import { getDb, getPool } from "../db/client";
import { accounts, connections } from "../db/schema";
import { atomic } from "../db/tx";
import { FakeAdapter } from "../test/fake-adapter";
import { makePerson, standardSetup, useEngineFixtures } from "../test/fixtures";
import { recordJobResult, recordListing, recordManualChange } from "./accounts";
import { compareAccounts, drift } from "./sync";

describe("account comparison", () => {
  useEngineFixtures();
  afterEach(() => vi.restoreAllMocks());

  it("uses four queries for drift and respects profile, status and connection eligibility", async () => {
    const { person: planned, connection, profile, team } = await standardSetup();
    const common = { workEmail: null, accessProfileId: profile.id };
    const active = await makePerson({ ...common, status: "active", firstName: "Active" });
    const former = await makePerson({ ...common, status: "offboarded", firstName: "Former" });
    const teamOnly = await makePerson({
      workEmail: null,
      teamId: team.id,
      status: "active",
      firstName: "Team",
    });
    await getDb()
      .insert(accounts)
      .values(
        [planned, former, teamOnly, null].map((person, index) => ({
          connectionId: connection.id,
          personId: person?.id,
          externalId: String(index),
          status: "active" as const,
        })),
      );

    const query = vi.spyOn(getPool(), "query");
    const result = await drift(connection);
    expect(query).toHaveBeenCalledTimes(4);
    query.mockRestore();
    expect(result).toEqual({
      missing_access: [{ id: active.id, name: "Active Lovelace" }],
      unexpected_access: [
        { id: planned.id, name: "Ada Lovelace", status: "planned" },
        { id: former.id, name: "Former Lovelace", status: "offboarded" },
        { id: teamOnly.id, name: "Team Lovelace", status: "active" },
      ],
      unlinked_active: 1,
    });
    await getDb().update(connections).set({ enabled: false }).where(eq(connections.id, connection.id));
    expect(await drift(connection)).toEqual({ ...result, missing_access: [] });
  });

  it("keeps a job's disable and a new account absent from an in-flight listing", async () => {
    const { person, connection } = await standardSetup();
    const other = await makePerson({ workEmail: null });
    const job = { personId: person.id, person, connection, connectionId: connection.id, groups: [] };
    const listed = externalAccount("first", { email: person.workEmail!, groups: new Set(["old"]) });
    await recordListing(connection, [listed]);
    vi.spyOn(FakeAdapter.prototype, "listAccounts").mockImplementationOnce(async () => {
      await atomic(async () => {
        await recordJobResult(
          { ...job, action: "disable_account" },
          disableResult(externalAccount("first", { active: false, groups: new Set() })),
        );
        await recordJobResult(
          { ...job, person: other, personId: other.id, action: "ensure_account" },
          ensureResult(externalAccount("second"), { created: true }),
        );
      });
      return [listed];
    });

    expect(await compareAccounts(connection)).toMatchObject({ status: "succeeded", summary: { missing: 0 } });
    expect(await getDb().select().from(accounts).orderBy(asc(accounts.id))).toMatchObject([
      { externalId: "first", status: "disabled", observedGroups: [] },
      { externalId: "second", status: "active", createdByApp: true },
    ]);

    // A genuinely fresh listing still applies.
    await recordListing(connection, [listed]);
    expect(await getDb().select().from(accounts).orderBy(asc(accounts.id))).toMatchObject([
      { externalId: "first", status: "active" },
      { externalId: "second", status: "missing" },
    ]);
  });

  it("links a newer manual placeholder without reverting the manual change", async () => {
    const { person, connection } = await standardSetup();
    vi.spyOn(FakeAdapter.prototype, "listAccounts").mockImplementationOnce(async () => {
      await atomic(() =>
        recordManualChange({
          personId: person.id,
          connectionId: connection.id,
          action: "disable_account",
          groups: [],
        }),
      );
      return [externalAccount("linked", { email: person.workEmail!, groups: new Set(["old"]) })];
    });
    expect(await compareAccounts(connection)).toMatchObject({
      status: "succeeded",
      summary: { new_links: 1 },
    });
    expect(await getDb().select().from(accounts)).toMatchObject([
      { personId: person.id, externalId: "linked", status: "disabled", observedGroups: null },
    ]);
  });

  it.each(["older", "newer"])(
    "uses the later fetch start when the %s request finishes first",
    async (first) => {
      const { connection } = await standardSetup();
      await recordListing(connection, [externalAccount("account")]);
      const oldStarted = Promise.withResolvers<void>();
      const newStarted = Promise.withResolvers<void>();
      const releaseOld = Promise.withResolvers<void>();
      const releaseNew = Promise.withResolvers<void>();
      vi.spyOn(FakeAdapter.prototype, "listAccounts")
        .mockImplementationOnce(async () => {
          oldStarted.resolve();
          await releaseOld.promise;
          return [externalAccount("account")];
        })
        .mockImplementationOnce(async () => {
          newStarted.resolve();
          await releaseNew.promise;
          return [externalAccount("account", { active: false })];
        });
      const older = compareAccounts(connection);
      await oldStarted.promise;
      const newer = compareAccounts(connection);
      await newStarted.promise;
      if (first === "older") {
        releaseOld.resolve();
        await older;
        releaseNew.resolve();
      } else {
        releaseNew.resolve();
        await newer;
        releaseOld.resolve();
      }
      expect((await older).status).toBe("succeeded");
      expect((await newer).status).toBe("succeeded");
      expect(await getDb().select().from(accounts)).toMatchObject([{ status: "disabled" }]);
    },
  );

  it("preserves an absence confirmed by a newer listing without counting it twice", async () => {
    const { connection } = await standardSetup();
    const listed = externalAccount("first");
    await recordListing(connection, [listed]);
    await recordListing(connection, []);
    vi.spyOn(FakeAdapter.prototype, "listAccounts").mockImplementationOnce(async () => {
      expect(await recordListing(connection, [])).toMatchObject({ missing: 0 });
      return [listed];
    });
    expect(await compareAccounts(connection)).toMatchObject({ status: "succeeded" });
    expect(await getDb().select().from(accounts)).toMatchObject([{ status: "missing" }]);
  });
});
