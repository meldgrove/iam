import pg from "pg";
import { logger } from "../logger";
import { connectionOptions } from "./client";
import { databaseErrorCode } from "./errors";

/**
 * PostgreSQL advisory locks: one worker at a time runs the schedule, and one
 * process at a time reads from connections or checks one. With several
 * workers, one can run jobs while another reads a big directory.
 */
export const SCHEDULE_LOCK_ID = 7_340_116_201;
export const SYNC_LOCK_ID = 7_340_116_202;

/** PostgreSQL's lock_not_available: the wait for the lock took too long. */
const LOCK_TIMEOUT_CODE = "55P03";

/**
 * Runs `fn` while this process holds the lock; null when another one holds
 * it, after waiting for it for `waitMs`. So nobody starts a workflow twice,
 * counts removals or reads a connection at the same time. The lock lives on
 * a connection of its own, held until `fn` ends.
 */
export async function exclusive<T>(
  lockId: number,
  fn: () => Promise<T>,
  { waitMs = 0 }: { waitMs?: number } = {},
): Promise<T | null> {
  // A connection outside the pool: `fn` needs the pool's connections, even
  // with DATABASE_POOL_SIZE=1. Ending it releases the lock, also after a failure.
  const client = new pg.Client(connectionOptions());
  client.on("error", (error) => logger.warn({ err: error }, "lock connection error"));
  await client.connect();
  try {
    if (!(await acquire(client, lockId, waitMs))) return null;
    return await fn();
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function acquire(client: pg.Client, lockId: number, waitMs: number): Promise<boolean> {
  if (waitMs <= 0) {
    const { rows } = await client.query<{ acquired: boolean }>(
      "select pg_try_advisory_lock($1) as acquired",
      [lockId],
    );
    return rows[0]!.acquired;
  }
  await client.query("select set_config('lock_timeout', $1, false)", [String(waitMs)]);
  try {
    await client.query("select pg_advisory_lock($1)", [lockId]);
    return true;
  } catch (error) {
    if (databaseErrorCode(error) === LOCK_TIMEOUT_CODE) return false;
    throw error;
  }
}
