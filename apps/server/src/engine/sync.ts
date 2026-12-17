import { and, asc, desc, eq, isNull, ne, notInArray, sql } from "drizzle-orm";
import { PERSON_TYPE_LABELS, SYNC_KIND_LABELS, SYNC_STATUS_LABELS } from "@iam/shared/labels";
import { AdapterError, AdapterKind, type Adapter, type HRRecord } from "../adapters/base";
import { SecretUnreadable } from "../core/crypto";
import { today } from "../core/time";
import {
  accessProfiles,
  accounts,
  connections,
  people,
  providerGroups,
  syncRuns,
  type Connection,
  type Person,
  type SyncKind,
  type SyncRun,
} from "../db/schema";
import { isConcurrentChange } from "../db/errors";
import { exclusive, SYNC_LOCK_ID } from "../db/lock";
import { atomic, q } from "../db/tx";
import { AppError } from "../core/errors";
import { logger } from "../logger";
import { listingStart, recordListing } from "./accounts";
import { record, userIdOf, type AuditActor as Actor } from "./audit";
import { adapterClassOf, buildAdapter, kindOf, syncIntervalMinutes } from "./connections";
import { fullName, hasAccess } from "./people";
import { grantingProfiles } from "./policy";
import { teamsFromGroups } from "./teams";

/**
 * Reads from connections: group import, account comparison and people
 * import. `readConnection` runs one for a person, `runDueSync` the one the
 * schedule owes. Both hold the same lock, so one read runs at a time, and a
 * read nobody finished is always one whose process stopped.
 *
 * None of these change anything in a connected app. The account comparison
 * records what the app lists (src/engine/accounts.ts links accounts to
 * people) and reports drift; fixing drift is a workflow an approver starts.
 * The people import creates and updates people but never offboards anyone by
 * itself: an end date does that through the schedule.
 */

export class SyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncError";
  }
}

async function run(
  connection: Connection,
  kind: SyncKind,
  actor: Actor,
  body: (adapter: Adapter) => Promise<Record<string, unknown>>,
): Promise<SyncRun> {
  const [created] = await q()
    .insert(syncRuns)
    .values({ connectionId: connection.id, kind, triggeredById: userIdOf(actor) })
    .returning();
  let status: SyncRun["status"];
  let summary: Record<string, unknown> = {};
  let error = "";
  try {
    const adapter = buildAdapter(connection);
    summary = await body(adapter);
    status = "succeeded";
  } catch (exception) {
    status = "failed";
    if (
      exception instanceof AdapterError ||
      exception instanceof SecretUnreadable ||
      exception instanceof SyncError
    ) {
      error = exception.message.slice(0, 2000);
    } else {
      // A failed read is reported, not thrown.
      logger.error({ err: exception, connectionId: connection.id, kind }, "a read from a connection failed");
      error = `Unexpected error (${exception instanceof Error ? exception.constructor.name : typeof exception}). The details are in the log.`;
    }
  }
  const finishedAt = new Date();
  const [saved] = await q()
    .update(syncRuns)
    .set({ status, summary, error, finishedAt })
    .where(eq(syncRuns.id, created!.id))
    .returning();
  await q().update(connections).set({ lastSyncAt: finishedAt }).where(eq(connections.id, connection.id));
  await record(
    `sync.${kind}`,
    `${SYNC_KIND_LABELS[kind]} from ${connection.name}: ${SYNC_STATUS_LABELS[status].toLowerCase()}`,
    { actor, target: { type: "syncrun", id: created!.id }, details: error ? { error } : {} },
  );
  return saved!;
}

/**
 * Closes reads whose process stopped midway (a restart, a crash, the
 * watchdog) as failed, and starts their connection's pause after a failure
 * now: a read that keeps stopping its worker then waits its turn instead of
 * coming first again and holding up every other read. Only while holding the
 * read lock: then no read runs.
 */
async function recoverStoppedReads(): Promise<void> {
  const now = new Date();
  const stopped = await q()
    .select({ run: syncRuns, connectionName: connections.name })
    .from(syncRuns)
    .innerJoin(connections, eq(connections.id, syncRuns.connectionId))
    .where(eq(syncRuns.status, "running"))
    .orderBy(asc(syncRuns.startedAt), asc(syncRuns.id));
  for (const { run: stoppedRun, connectionName } of stopped) {
    await atomic(async () => {
      const error = "The app stopped during this read.";
      await q()
        .update(syncRuns)
        .set({ status: "failed", error, finishedAt: now })
        .where(eq(syncRuns.id, stoppedRun.id));
      await q()
        .update(connections)
        .set({ lastSyncAt: now })
        .where(eq(connections.id, stoppedRun.connectionId));
      await record(
        `sync.${stoppedRun.kind}`,
        `${SYNC_KIND_LABELS[stoppedRun.kind]} from ${connectionName}: failed`,
        {
          target: { type: "syncrun", id: stoppedRun.id },
          details: { error },
        },
      );
    });
  }
}

const READS: Record<SyncKind, (connection: Connection, actor: Actor) => Promise<SyncRun>> = {
  groups: importGroups,
  accounts: compareAccounts,
  people: importPeople,
};

/** How long a person's read waits for another one, such as a connection check, to end. */
const READ_WAIT_MS = 5_000;

/**
 * Runs a read a person starts, or the operator. A read that fails is
 * reported in its run, not thrown; only one that could not start is refused.
 */
export async function readConnection(
  connection: Connection,
  kind: SyncKind,
  actor: Actor = null,
): Promise<SyncRun> {
  const done = await exclusive(SYNC_LOCK_ID, () => READS[kind](connection, actor), { waitMs: READ_WAIT_MS });
  if (done === null)
    throw new AppError(409, "busy", "Another connection read is running. Try again in a minute.");
  return done;
}

// -- the schedule's reads --------------------------------------------------------------

/**
 * A failed read comes again sooner than its interval: after 15 minutes, then
 * 30, 60 and so on, never later than the interval.
 */
export const SYNC_RETRY_MINUTES = 15;

/** The read that keeps a connection up to date, which the schedule repeats. */
export function regularRead(connection: Connection): SyncKind {
  return kindOf(connection) === AdapterKind.HR_SOURCE ? "people" : "accounts";
}

/** When the connection's next read is due; null when it never ran. */
async function syncDueAt(connection: Connection, kind: SyncKind): Promise<Date | null> {
  if (connection.lastSyncAt === null) return null;
  const interval = syncIntervalMinutes(connection);
  // Enough runs for the pause after failures to reach the interval.
  const history = Math.max(Math.floor(interval / SYNC_RETRY_MINUTES), 1).toString(2).length + 1;
  const runs = await q()
    .select({ status: syncRuns.status })
    .from(syncRuns)
    .where(and(eq(syncRuns.connectionId, connection.id), eq(syncRuns.kind, kind)))
    .orderBy(desc(syncRuns.startedAt), desc(syncRuns.id))
    .limit(history);
  let failures = 0;
  for (const run of runs) {
    if (run.status !== "failed") break;
    failures += 1;
  }
  const minutes = failures > 0 ? Math.min(interval, SYNC_RETRY_MINUTES * 2 ** (failures - 1)) : interval;
  return new Date(connection.lastSyncAt.getTime() + minutes * 60_000);
}

/** The reads that are due, the most overdue first. */
async function dueSyncs(): Promise<{ connection: Connection; kind: SyncKind }[]> {
  const now = new Date();
  const due: { dueAt: Date; connection: Connection; kind: SyncKind }[] = [];
  for (const connection of await q().select().from(connections).where(eq(connections.enabled, true))) {
    if (syncIntervalMinutes(connection) <= 0) continue;
    const kind = regularRead(connection);
    if (kind === "accounts" && !canCompareAccounts(connection)) continue;
    const dueAt = (await syncDueAt(connection, kind)) ?? new Date(0);
    if (dueAt <= now) due.push({ dueAt, connection, kind });
  }
  due.sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime() || a.connection.id - b.connection.id);
  return due.map(({ connection, kind }) => ({ connection, kind }));
}

/**
 * Runs the most overdue people import or account comparison. One read per
 * call: a slow connection then holds up the worker's jobs for one read, not
 * for all of them.
 */
export async function runDueSync(): Promise<SyncRun | null> {
  return exclusive(SYNC_LOCK_ID, async () => {
    await recoverStoppedReads();
    const [first] = await dueSyncs();
    if (!first) return null;
    return READS[first.kind](first.connection, null);
  });
}

// -- groups ------------------------------------------------------------------------

async function importGroups(connection: Connection, actor: Actor): Promise<SyncRun> {
  return run(connection, "groups", actor, async (adapter) => {
    if (!adapter.supportsGroups) throw new SyncError(`${connection.name} has no groups to import.`);
    const groups = await adapter.listGroups();
    const now = new Date();
    const seen = new Set<string>();
    let created = 0;
    let updated = 0;
    let gone = 0;
    await atomic(async () => {
      for (const group of groups) {
        seen.add(group.externalId);
        const values = {
          name: group.name.slice(0, 255),
          path: group.path.slice(0, 500),
          description: group.description,
          missing: false,
          manual: false,
          seenAt: now,
        };
        // One statement, so an import running at the same time cannot make it collide.
        const [row] = await q()
          .insert(providerGroups)
          .values({ ...values, connectionId: connection.id, externalId: group.externalId })
          .onConflictDoUpdate({
            target: [providerGroups.connectionId, providerGroups.externalId],
            set: values,
          })
          .returning({ inserted: sql<boolean>`(xmax = 0)` });
        if (row!.inserted) created += 1;
        else updated += 1;
      }
      const missing = await q()
        .update(providerGroups)
        .set({ missing: true })
        .where(
          and(
            eq(providerGroups.connectionId, connection.id),
            eq(providerGroups.manual, false),
            eq(providerGroups.missing, false),
            seen.size > 0 ? notInArray(providerGroups.externalId, [...seen]) : undefined,
          ),
        )
        .returning({ id: providerGroups.id });
      gone = missing.length;
      await q().update(connections).set({ groupsSyncedAt: now }).where(eq(connections.id, connection.id));
    });
    const summary: Record<string, unknown> = { groups: seen.size, created, updated, missing: gone };
    const teamRoot = adapter.teamRoot();
    if (teamRoot) summary.teams = await teamsFromGroups(connection, teamRoot, actor);
    return summary;
  });
}

// -- accounts ------------------------------------------------------------------------

export function canCompareAccounts(connection: Connection): boolean {
  const cls = adapterClassOf(connection);
  if (cls === null || cls.kind !== AdapterKind.PROVISIONING || !cls.supportsAccountListing) return false;
  let adapter: Adapter;
  try {
    adapter = buildAdapter(connection);
  } catch {
    return false;
  }
  try {
    return adapter.canReadAccounts();
  } catch {
    return false;
  }
}

/**
 * A scheduled comparison that would mark at least this many accounts, and
 * more than half of those the app saw, as not found records nothing.
 */
export const VANISHED_LIMIT = 10;

async function compareAccounts(connection: Connection, actor: Actor): Promise<SyncRun> {
  return run(connection, "accounts", actor, async (adapter) => {
    if (!canCompareAccounts(connection)) throw new SyncError(`${connection.name} cannot list accounts.`);
    const startedAt = await listingStart();
    const listed = await adapter.listAccounts();
    if (actor === null) await checkListing(connection, listed);
    return { ...(await recordListing(connection, listed, startedAt)), ...(await drift(connection)) };
  });
}

/**
 * Refuses a listing that lacks most of the accounts the app saw: such an
 * answer (an empty page, a permission that changed) is more likely broken
 * than true. A comparison an admin starts records it anyway.
 */
async function checkListing(connection: Connection, listed: { externalId: string }[]): Promise<void> {
  const seen = new Set(listed.map((account) => account.externalId));
  const rows = await q()
    .select({ externalId: accounts.externalId })
    .from(accounts)
    .where(
      and(
        eq(accounts.connectionId, connection.id),
        ne(accounts.externalId, ""),
        ne(accounts.status, "missing"),
      ),
    );
  const known = new Set(rows.map((row) => row.externalId));
  const vanished = [...known].filter((id) => !seen.has(id)).length;
  if (vanished >= VANISHED_LIMIT && vanished * 2 > known.size) {
    throw new SyncError(
      `${connection.name} listed ${seen.size} accounts, without ${vanished} of the ` +
        `${known.size} it listed before. Nothing was recorded: an answer like this is more ` +
        "likely broken than true. If the accounts are really gone, use Compare accounts now.",
    );
  }
}

/** Differences between desired access and the accounts last seen. */
export async function drift(connection: Connection): Promise<Record<string, unknown>> {
  const profiles = await grantingProfiles(connection.id);
  const linked = await q()
    .select({ personId: accounts.personId, status: accounts.status })
    .from(accounts)
    .where(and(eq(accounts.connectionId, connection.id), sql`${accounts.personId} is not null`))
    .orderBy(asc(accounts.id));
  const byPerson = new Map(linked.map((account) => [account.personId!, account]));
  const missingAccess: { id: number; name: string }[] = [];
  const unexpectedAccess: { id: number; name: string; status: string }[] = [];
  const everyone = await q()
    .select({
      id: people.id,
      firstName: people.firstName,
      lastName: people.lastName,
      status: people.status,
      accessProfileId: people.accessProfileId,
    })
    .from(people)
    .orderBy(asc(people.lastName), asc(people.firstName), asc(people.id));
  for (const person of everyone) {
    const shouldHave =
      hasAccess(person) && person.accessProfileId !== null && profiles.has(person.accessProfileId);
    const account = byPerson.get(person.id);
    const active = account !== undefined && account.status === "active";
    if (shouldHave && !active && person.status === "active") {
      missingAccess.push({ id: person.id, name: fullName(person) });
    }
    // Planned people keep what a cancelled onboarding created.
    if (active && !shouldHave && ["planned", "offboarded", "archived", "active"].includes(person.status)) {
      unexpectedAccess.push({ id: person.id, name: fullName(person), status: person.status });
    }
  }
  const [unlinked] = await q()
    .select({ count: sql<number>`count(*)` })
    .from(accounts)
    .where(
      and(eq(accounts.connectionId, connection.id), isNull(accounts.personId), eq(accounts.status, "active")),
    );
  return {
    missing_access: missingAccess,
    unexpected_access: unexpectedAccess,
    unlinked_active: Number(unlinked?.count ?? 0),
  };
}

// -- people ----------------------------------------------------------------------------

type PeopleSummary = {
  records: number;
  created: { id: number; name: string }[];
  updated: { id: number; name: string; fields: string[] }[];
  work_email_differs: Record<string, unknown>[];
  inactive_without_end_date: { id: number; name: string }[];
  not_listed: { id: number; name: string }[];
  skipped?: { source_id: string; reason: string }[];
};

/** What one record adds to the summary. */
type RecordSummary = Pick<
  PeopleSummary,
  "created" | "updated" | "work_email_differs" | "inactive_without_end_date"
>;

async function importPeople(connection: Connection, actor: Actor): Promise<SyncRun> {
  return run(connection, "people", actor, async (adapter) => {
    if (kindOf(connection) !== AdapterKind.HR_SOURCE)
      throw new SyncError(`${connection.name} does not import people.`);
    const records = await adapter.listPeople();
    const summary: PeopleSummary = {
      records: records.length,
      created: [],
      updated: [],
      work_email_differs: [],
      inactive_without_end_date: [],
      not_listed: [],
    };
    const listedIds = new Set<string>();
    const skipped: [string, string][] = [];
    for (const item of records) {
      listedIds.add(item.externalId);
      // Counts only once the record is saved: a rolled back one is not in the summary.
      const found: RecordSummary = {
        created: [],
        updated: [],
        work_email_differs: [],
        inactive_without_end_date: [],
      };
      try {
        await atomic(() => importRecord(connection, item, found, actor));
      } catch (error) {
        // Someone took the same work email meanwhile: one record must not hold up
        // the others, whose end dates start their offboarding. Anything else
        // (a lost database) ends the import.
        if (!isConcurrentChange(error)) throw error;
        skipped.push([
          item.externalId,
          "Someone else changed this at the same time. The next import tries again.",
        ]);
        continue;
      }
      summary.created.push(...found.created);
      summary.updated.push(...found.updated);
      summary.work_email_differs.push(...found.work_email_differs);
      summary.inactive_without_end_date.push(...found.inactive_without_end_date);
    }
    const notListed = await q()
      .select()
      .from(people)
      .where(
        and(
          eq(people.sourceConnectionId, connection.id),
          listedIds.size > 0 ? notInArray(people.sourceId, [...listedIds]) : undefined,
          notInArray(people.status, ["offboarded", "archived"]),
        ),
      )
      .orderBy(asc(people.lastName), asc(people.firstName), asc(people.id))
      .limit(100);
    summary.not_listed = notListed.map((person) => ({ id: person.id, name: fullName(person) }));
    summary.skipped = [...skipped, ...(adapter.skipped ?? [])]
      .slice(0, 100)
      .map(([sourceId, reason]) => ({ source_id: sourceId, reason }));
    return summary;
  });
}

const IMPORTED_FIELDS = [
  "firstName",
  "lastName",
  "personalEmail",
  "jobTitle",
  "personType",
  "startDate",
  "endDate",
  "contractEndDate",
  "terminationDate",
  "lastDayAtWork",
  "department",
] as const;
const FIELD_NAMES: Record<string, string> = {
  firstName: "first_name",
  lastName: "last_name",
  personalEmail: "personal_email",
  jobTitle: "job_title",
  personType: "person_type",
  startDate: "start_date",
  endDate: "end_date",
  contractEndDate: "contract_end_date",
  terminationDate: "termination_date",
  lastDayAtWork: "last_day_at_work",
  department: "department",
};

const iexact = (column: typeof people.workEmail, value: string) => sql`lower(${column}) = lower(${value})`;

/** Imports one HR record; importPeople runs each in its own transaction (exported for tests). */
export async function importRecord(
  connection: Connection,
  item: HRRecord,
  summary: RecordSummary,
  actor: Actor,
): Promise<void> {
  // Locked: the import saves the whole row, which must not write back a status
  // a workflow changed meanwhile.
  let [person] = await q()
    .select()
    .from(people)
    .where(and(eq(people.sourceConnectionId, connection.id), eq(people.sourceId, item.externalId)))
    .orderBy(asc(people.lastName), asc(people.firstName), asc(people.id))
    .limit(1)
    .for("no key update");
  const email = (item.workEmail || "").trim().toLowerCase();
  if (person === undefined && email) {
    [person] = await q()
      .select()
      .from(people)
      .where(and(iexact(people.workEmail, email), eq(people.sourceId, "")))
      .orderBy(asc(people.lastName), asc(people.firstName), asc(people.id))
      .limit(1)
      .for("no key update");
  }
  const values = {
    firstName: item.firstName.trim().slice(0, 150),
    lastName: item.lastName.trim().slice(0, 150),
    personalEmail: (item.personalEmail || "").trim().slice(0, 254),
    jobTitle: (item.jobTitle || "").slice(0, 200),
    personType: (item.personType in PERSON_TYPE_LABELS
      ? item.personType
      : "employee") as Person["personType"],
    startDate: item.startDate,
    endDate: item.endDate,
    contractEndDate: item.contractEndDate,
    terminationDate: item.terminationDate,
    lastDayAtWork: item.lastDayAtWork,
    // Suggests a team; an approver puts the person in it (src/engine/teams.ts).
    department: (item.team || "").trim().slice(0, 200),
  };
  const [manager] = item.managerEmail
    ? await q()
        .select()
        .from(people)
        .where(and(iexact(people.workEmail, item.managerEmail), ne(people.status, "archived")))
        .orderBy(asc(people.lastName), asc(people.firstName), asc(people.id))
        .limit(1)
    : [];
  if (person === undefined) {
    if (!item.active || (item.endDate && item.endDate < today())) return;
    if (email && (await workEmailTaken(email))) {
      summary.work_email_differs.push({ source_id: item.externalId, email });
      return;
    }
    const profile = await defaultProfileFor(values.personType);
    const [created] = await q()
      .insert(people)
      .values({
        ...values,
        workEmail: email || null,
        managerId: manager?.id ?? null,
        accessProfileId: profile,
        sourceConnectionId: connection.id,
        sourceId: item.externalId,
      })
      .returning();
    summary.created.push({ id: created!.id, name: fullName(created!) });
    await record("person.imported", `Imported ${fullName(created!)} from ${connection.name}`, {
      actor,
      personId: created!.id,
      target: { type: "person", id: created!.id },
    });
    return;
  }
  const changed: Record<string, [string, string]> = {};
  const update: Partial<Person> = {};
  for (const name of IMPORTED_FIELDS) {
    const before = person[name] ?? null;
    const after = values[name] ?? null;
    if (before !== after && !(name === "personalEmail" && !after)) {
      changed[FIELD_NAMES[name]!] = [String(before ?? ""), String(after ?? "")];
      Object.assign(update, { [name]: after });
    }
  }
  if (manager !== undefined && manager.id !== person.id && person.managerId !== manager.id) {
    changed.manager = [await personName(person.managerId), fullName(manager)];
    update.managerId = manager.id;
  }
  if (!person.sourceId) {
    update.sourceConnectionId = connection.id;
    update.sourceId = item.externalId;
    changed.source = ["", connection.name];
  }
  // Somebody else may have the address, e.g. the same person added by hand: the
  // other fields count all the same, above all the end date.
  if (email && !person.workEmail && !(await workEmailTaken(email))) {
    update.workEmail = email;
    changed.work_email = ["", email];
  } else if (email && person.workEmail?.toLowerCase() !== email) {
    summary.work_email_differs.push({ id: person.id, name: fullName(person), email });
  }
  if (!item.active && !item.endDate) {
    summary.inactive_without_end_date.push({ id: person.id, name: fullName(person) });
  }
  if ("start_date" in changed) update.onboardingPaused = false;
  if (Object.keys(changed).length > 0) {
    await q().update(people).set(update).where(eq(people.id, person.id));
    const saved = { ...person, ...update };
    summary.updated.push({ id: person.id, name: fullName(saved), fields: Object.keys(changed).sort() });
    await record("person.updated", `Updated ${fullName(saved)} from ${connection.name}`, {
      actor,
      personId: person.id,
      target: { type: "person", id: person.id },
      details: { changes: changed },
    });
  }
}

async function workEmailTaken(email: string): Promise<boolean> {
  const taken = await q()
    .select({ id: people.id })
    .from(people)
    .where(iexact(people.workEmail, email))
    .limit(1);
  return taken.length > 0;
}

/** The access profile that is the default for a person type, if any. */
export async function defaultProfileFor(personType: string): Promise<number | null> {
  const profiles = await q().select().from(accessProfiles).orderBy(asc(accessProfiles.name));
  return profiles.find((profile) => (profile.defaultFor ?? []).includes(personType))?.id ?? null;
}

async function personName(id: number | null): Promise<string> {
  if (id === null) return "";
  const [row] = await q().select().from(people).where(eq(people.id, id));
  return row ? fullName(row) : "";
}
