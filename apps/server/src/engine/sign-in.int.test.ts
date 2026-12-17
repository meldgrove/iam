import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TransientError } from "../adapters/base";
import { getDb } from "../db/client";
import { accounts, auditEvents, jobs, tasks, type Task } from "../db/schema";
import { inTransaction } from "../db/tx";
import { logger } from "../logger";
import { FakeAdapter, STORE } from "../test/fake-adapter";
import { standardSetup, useEngineFixtures } from "../test/fixtures";
import * as audit from "./audit";
import * as email from "./email";
import { claimNextJob, runJob } from "./jobs";
import { startWorkflow } from "./lifecycle";

const password = "test-initial-sign-in";

async function credentials() {
  return getDb().select().from(tasks).where(eq(tasks.kind, "credentials"));
}

describe("first sign-in after the account commits", () => {
  useEngineFixtures();
  afterEach(() => vi.restoreAllMocks());

  it.each(["succeeded", "queued"])(
    "has a recovery task before sending when the job is %s",
    async (status) => {
      const { person } = await standardSetup();
      FakeAdapter.password = password;
      if (status === "queued") STORE.failGroupWith = new TransientError("Try groups later");
      const logs = [vi.spyOn(logger, "info"), vi.spyOn(logger, "warn"), vi.spyOn(logger, "error")];
      const notify = vi.spyOn(email, "notifyTasks");
      let beforeSend: Task[] = [];
      let committed = false;
      const send = vi.spyOn(email, "sendEmail").mockImplementationOnce(async () => {
        // A worker stopping here leaves only what another database session can see.
        beforeSend = await credentials();
        const [job] = await getDb().select().from(jobs);
        const [account] = await getDb().select().from(accounts);
        committed = !inTransaction() && job?.status === status && account?.status === "active";
        return true;
      });
      await startWorkflow(person.id, "onboarding");
      await runJob((await claimNextJob())!);
      expect(committed).toBe(true);
      expect(beforeSend).toMatchObject([{ status: "open", personId: person.id }]);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![2]).toContain(password);
      expect(notify).not.toHaveBeenCalled();
      const afterSend = await credentials();
      expect(afterSend).toEqual([]);
      const events = await getDb().select().from(auditEvents);
      expect(events.filter((event) => event.action === "credentials.sent")).toHaveLength(1);
      expect(
        JSON.stringify([
          beforeSend,
          afterSend,
          events,
          await getDb().select().from(jobs),
          logs.map((log) => log.mock.calls),
        ]),
      ).not.toContain(password);
    },
  );

  it("updates and announces the same open task when delivery fails", async () => {
    const { person } = await standardSetup();
    FakeAdapter.password = password;
    let original: Task | undefined;
    vi.spyOn(email, "sendEmail").mockImplementationOnce(async () => {
      [original] = await credentials();
      return false;
    });
    const notify = vi.spyOn(email, "notifyTasks").mockResolvedValue(undefined);
    await startWorkflow(person.id, "onboarding");
    await runJob((await claimNextJob())!);
    expect(original).toMatchObject({ status: "open" });
    const remaining = await credentials();
    expect(remaining).toMatchObject([
      {
        id: original!.id,
        status: "open",
        instructions: expect.stringContaining("could not email"),
      },
    ]);
    expect(notify).toHaveBeenCalledExactlyOnceWith(remaining);
    expect(JSON.stringify(remaining)).not.toContain(password);
  });

  it("preserves the recovery task if confirmation cannot commit and never resends on group retry", async () => {
    const { person } = await standardSetup();
    FakeAdapter.password = password;
    STORE.failGroupWith = new TransientError("Try groups later");
    const send = vi.spyOn(email, "sendEmail").mockImplementationOnce(async () => {
      vi.spyOn(audit, "record").mockRejectedValueOnce(new Error("Confirmation interrupted"));
      return true;
    });
    await startWorkflow(person.id, "onboarding");
    const job = await runJob((await claimNextJob())!);
    expect(await credentials()).toMatchObject([{ status: "open" }]);
    await getDb().update(jobs).set({ nextAttemptAt: new Date() }).where(eq(jobs.id, job.id));
    expect((await runJob((await claimNextJob())!)).status).toBe("succeeded");
    expect(send).toHaveBeenCalledTimes(1);
    expect(await credentials()).toMatchObject([{ status: "open" }]);
  });

  it("delivers a fresh password when a group retry has to recreate the account", async () => {
    const { person } = await standardSetup();
    FakeAdapter.password = password;
    STORE.failGroupWith = new TransientError("Try groups later");
    let replacement: Task[] = [];
    const send = vi
      .spyOn(email, "sendEmail")
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(async () => {
        replacement = await credentials();
        return true;
      });
    vi.spyOn(email, "notifyTasks").mockResolvedValue(undefined);
    await startWorkflow(person.id, "onboarding");
    const job = await runJob((await claimNextJob())!);
    const [original] = await credentials();
    expect(original?.status).toBe("open");
    STORE.accounts.clear();
    FakeAdapter.password = "replacement-password";
    await getDb().update(jobs).set({ nextAttemptAt: new Date() }).where(eq(jobs.id, job.id));
    expect((await runJob((await claimNextJob())!)).status).toBe("succeeded");
    expect(send).toHaveBeenCalledTimes(2);
    expect(replacement).toMatchObject([{ status: "open" }]);
    expect(replacement[0]!.id).not.toBe(original!.id);
    expect(send.mock.calls[1]![2]).toContain("replacement-password");
    expect(await credentials()).toEqual([]);
  });

  it("keeps a task closed by an operator while the email was in flight", async () => {
    const { person } = await standardSetup();
    FakeAdapter.password = password;
    vi.spyOn(email, "sendEmail").mockImplementationOnce(async () => {
      await getDb()
        .update(tasks)
        .set({ status: "cancelled", note: "Handled separately" })
        .where(eq(tasks.kind, "credentials"));
      return true;
    });
    await startWorkflow(person.id, "onboarding");
    await runJob((await claimNextJob())!);
    expect(await credentials()).toMatchObject([{ status: "cancelled", note: "Handled separately" }]);
  });
});
