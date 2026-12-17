import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addDays, today } from "../core/time";
import { getDb } from "../db/client";
import { appSettings, people, workflows } from "../db/schema";
import { makePerson, useEngineFixtures } from "../test/fixtures";
import * as lifecycle from "./lifecycle";
import { startDueOffboarding } from "./schedule";
import { loadSettings } from "./settings";

describe("automatic offboarding", () => {
  useEngineFixtures();
  afterEach(() => vi.restoreAllMocks());

  it("honours a pause between selection and start while preserving manual offboarding", async () => {
    const person = await makePerson({ status: "active", endDate: addDays(today(), -1) });
    await loadSettings();
    await getDb().update(appSettings).set({ automaticOffboarding: true }).where(eq(appSettings.id, 1));
    const start = lifecycle.startWorkflow;
    const attempt = vi.spyOn(lifecycle, "startWorkflow").mockImplementationOnce(async (...args) => {
      await getDb().update(appSettings).set({ automaticOffboarding: false }).where(eq(appSettings.id, 1));
      return start(...args);
    });
    expect(await startDueOffboarding()).toEqual([]);
    expect(attempt).toHaveBeenCalledExactlyOnceWith(person.id, "offboarding", { automatic: true });
    expect(await getDb().select().from(workflows)).toEqual([]);
    expect(await getDb().select().from(people)).toMatchObject([{ status: "active" }]);
    expect(await start(person.id, "offboarding")).toMatchObject({ personId: person.id });
  });
});
