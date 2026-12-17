import { lockPerson, hasAccess } from "./people";
import { record } from "./audit";
import { and, eq, gte, inArray, isNotNull, lt, lte, or, isNull, sql } from "drizzle-orm";
import { addDays, formatDate, today } from "../core/time";
import {
  accessRequests,
  accessSources,
  accessTargets,
  accounts,
  connections,
  people,
  users,
  type Workflow,
} from "../db/schema";
import { exclusive, SCHEDULE_LOCK_ID, SYNC_LOCK_ID } from "../db/lock";
import { atomic, q } from "../db/tx";
import { logger } from "../logger";
import { canTestConnection, testConnection } from "./connections";
import { settleFinishedWorkflows } from "./jobs";
import { LifecycleError, startWorkflow } from "./lifecycle";
import { loadSettings } from "./settings";

/**
 * What the worker starts on its own: onboarding before start dates,
 * offboarding after end dates, and connection checks. The reads it starts
 * are in sync.ts (runDueSync).
 */

const CHECK_INTERVAL_MINUTES = 15;

export async function startDueOnboarding(): Promise<Workflow[]> {
  const settings = await loadSettings();
  if (!settings.automaticOnboarding) return [];
  const horizon = addDays(today(), settings.onboardingLeadDays);
  const due = await q()
    .select()
    .from(people)
    .where(
      and(
        eq(people.status, "planned"),
        isNotNull(people.startDate),
        lte(people.startDate, horizon),
        isNotNull(people.accessProfileId),
        eq(people.onboardingPaused, false),
        or(isNull(people.endDate), gte(people.endDate, today())),
      ),
    )
    .orderBy(people.lastName, people.firstName, people.id);
  const started: Workflow[] = [];
  for (const person of due) {
    try {
      started.push(
        await startWorkflow(person.id, "onboarding", {
          automatic: true,
          reason: `starts on ${formatDate(person.startDate!)}`,
        }),
      );
    } catch (error) {
      // One person must not stop the schedule.
      if (error instanceof LifecycleError)
        logger.info({ personId: person.id, reason: error.message }, "onboarding not started");
      else logger.error({ err: error, personId: person.id }, "onboarding failed to start");
    }
  }
  return started;
}

export async function startDueOffboarding(): Promise<Workflow[]> {
  const settings = await loadSettings();
  if (!settings.automaticOffboarding) return [];
  const due = await q()
    .select()
    .from(people)
    .where(
      and(
        inArray(people.status, ["onboarding", "active", "planned"]),
        isNotNull(people.endDate),
        lt(people.endDate, today()),
      ),
    )
    .orderBy(people.lastName, people.firstName, people.id);
  const started: Workflow[] = [];
  for (const person of due) {
    if (person.status === "planned") {
      const [account] = await q()
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.personId, person.id))
        .limit(1);
      const [user] = await q()
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.personId, person.id), eq(users.isActive, true)))
        .limit(1);
      if (!account && !user) continue;
    }
    try {
      started.push(await startWorkflow(person.id, "offboarding", { automatic: true }));
    } catch (error) {
      if (error instanceof LifecycleError)
        logger.info({ personId: person.id, reason: error.message }, "offboarding not started");
      else logger.error({ err: error, personId: person.id }, "offboarding failed to start");
    }
  }
  return started;
}

/** Check one connection per round, giving priority to those least recently attempted. */
export async function runDueConnectionCheck(): Promise<void> {
  await exclusive(SYNC_LOCK_ID, async () => {
    const connection = await atomic(async () => {
      const now = new Date();
      const cutoff = new Date(now.getTime() - CHECK_INTERVAL_MINUTES * 60_000);
      const overdue = await q()
        .select()
        .from(connections)
        .where(
          and(
            eq(connections.enabled, true),
            or(isNull(connections.checkedAt), lte(connections.checkedAt, cutoff)),
            or(isNull(connections.checkAttemptedAt), lte(connections.checkAttemptedAt, cutoff)),
          ),
        )
        .orderBy(
          sql`greatest(${connections.checkedAt}, ${connections.checkAttemptedAt}) asc nulls first`,
          connections.id,
        )
        .for("update");
      const next = overdue.find(canTestConnection);
      if (next) {
        // A stopped check waits its turn after restart. Last check still shows the last result.
        await q().update(connections).set({ checkAttemptedAt: now }).where(eq(connections.id, next.id));
      }
      return next;
    });
    if (connection) await testConnection(connection);
  });
}

// Sign-in already ignores expired memberships. Queue changes at affected
// connections in the same commit as removing the direct membership.
export async function expireAccess() {
  const date = today();
  const due = await q()
    .selectDistinct({ id: accessSources.personId })
    .from(accessSources)
    .where(lt(accessSources.until, date));
  for (const { id } of due) {
    if (!id) continue;
    try {
      await atomic(async () => {
        const person = await lockPerson(id);
        const removed = await q()
          .delete(accessSources)
          .where(and(eq(accessSources.personId, id), lt(accessSources.until, date)))
          .returning({ id: accessSources.groupId });
        if (!removed.length) return;
        const targets = await q()
          .selectDistinct({ id: accessTargets.connectionId })
          .from(accessTargets)
          .where(
            inArray(
              accessTargets.groupId,
              removed.map((g) => g.id),
            ),
          );
        if (hasAccess(person) && targets.length)
          await startWorkflow(id, "access_update", {
            automatic: true,
            connections: targets.map((t) => t.id),
            reason: "Access group membership expired",
          });
        await record("access.expired", "Expired access group membership", {
          personId: id,
          details: { removed },
        });
      });
    } catch (error) {
      logger.error({ err: error, personId: id }, "access expiry failed");
    }
  }
  await atomic(async () => {
    const expired = await q()
      .update(accessRequests)
      .set({ status: "expired" })
      .where(and(eq(accessRequests.status, "open"), lt(accessRequests.until, date)))
      .returning();
    for (const r of expired)
      await record("access_request.expired", "Expired request for " + r.name, {
        personId: r.personId,
        target: { type: "access_request", id: r.id },
      });
  });
}

export async function runSchedule(): Promise<Record<string, number>> {
  const summary = await exclusive(SCHEDULE_LOCK_ID, async () => {
    await expireAccess();
    return {
      onboarding: (await startDueOnboarding()).length,
      offboarding: (await startDueOffboarding()).length,
      settled: await settleFinishedWorkflows(),
    };
  });
  return summary ?? {};
}
