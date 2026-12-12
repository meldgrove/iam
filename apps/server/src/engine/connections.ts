import { isDeepStrictEqual } from "node:util";
import { eq } from "drizzle-orm";
import { config } from "../config";
import { decrypt, encrypt, SecretUnreadable } from "../core/crypto";
import {
  AdapterError,
  AdapterKind,
  readOnly,
  type Adapter,
  type AdapterClass,
  type AdapterOptions,
  type TestResult,
} from "../adapters/base";
import { getAdapterClass } from "../adapters/registry";
import { connections, type Connection } from "../db/schema";
import { atomic, q } from "../db/tx";
import { logger } from "../logger";
import { record, type Actor } from "./audit";

/** What the app knows about a connection from its adapter and settings. */

export function adapterClassOf(connection: Pick<Connection, "adapter">): AdapterClass | null {
  return getAdapterClass(connection.adapter);
}

/** The connection's kind; empty for an adapter this version does not know. */
export function kindOf(connection: Pick<Connection, "adapter">): AdapterKind | "" {
  return adapterClassOf(connection)?.kind ?? "";
}

/** The decrypted secrets. Throws SecretUnreadable when no configured key reads them. */
export function secretsOf(connection: Pick<Connection, "secretData">): Record<string, string> {
  if (!connection.secretData) return {};
  return JSON.parse(decrypt(connection.secretData)) as Record<string, string>;
}

/** The encrypted form of secrets; empty for none. */
export function encryptSecrets(values: Record<string, string>): string {
  return Object.keys(values).length > 0 ? encrypt(JSON.stringify(values)) : "";
}

export function configOf(connection: Pick<Connection, "settings" | "secretData">): Record<string, unknown> {
  return { ...connection.settings, ...secretsOf(connection) };
}

/** The adapter for this connection. In read-only mode it can only read. */
export function buildAdapter(
  connection: Connection,
  options: Omit<AdapterOptions, "connectionId"> = {},
): Adapter {
  const cls = adapterClassOf(connection);
  if (cls === null) throw new Error(`Unknown adapter ${JSON.stringify(connection.adapter)}`);
  const adapter = new cls(configOf(connection), { ...options, connectionId: connection.id });
  return config().READ_ONLY ? readOnly(adapter) : adapter;
}

export function canTestConnection(connection: Connection): boolean {
  if (!adapterClassOf(connection)) return false;
  try {
    return buildAdapter(connection).canTestConnection();
  } catch {
    // Let the test record unreadable secrets or other configuration errors.
    return true;
  }
}

/** Runs the same check for the worker, the test button and the CLI. */
export async function testConnection(connection: Connection, actor?: Actor): Promise<TestResult> {
  const startedAt = new Date();
  let result: TestResult;
  try {
    result = await buildAdapter(connection).testConnection();
  } catch (error) {
    if (error instanceof AdapterError || error instanceof SecretUnreadable) {
      result = { ok: false, message: error.message };
    } else {
      const errorType = error instanceof Error ? error.constructor.name : typeof error;
      logger.error({ err: error, connectionId: connection.id }, "connection test failed");
      result = { ok: false, message: `Unexpected error (${errorType}).` };
    }
  }
  await atomic(async () => {
    const [current] = await q()
      .select()
      .from(connections)
      .where(eq(connections.id, connection.id))
      .for("update");
    // The test ran outside the transaction. An edit or a newer test can supersede it.
    const applies =
      current &&
      (current.checkedAt === null || current.checkedAt < startedAt) &&
      current.adapter === connection.adapter &&
      current.enabled === connection.enabled &&
      current.secretData === connection.secretData &&
      isDeepStrictEqual(current.settings, connection.settings);
    const status = result.ok ? "ok" : "error";
    if (applies) {
      await q()
        .update(connections)
        .set({ status, statusMessage: result.message.slice(0, 2000), checkedAt: startedAt })
        .where(eq(connections.id, connection.id));
    }
    // Routine checks refresh the timestamp. Audit manual tests and changes in health.
    if (actor || (applies && current.status !== status)) {
      const name = current?.name ?? connection.name;
      await record("connection.tested", `Tested ${name}: ${result.ok ? "connected" : "error"}`, {
        actor,
        target: { type: "connection", id: connection.id },
      });
    }
  });
  return result;
}

export function supportsGroups(connection: Connection): boolean {
  const cls = adapterClassOf(connection);
  return Boolean(cls && cls.groupsEnabled(connection.settings));
}

export function canImportGroups(connection: Connection): boolean {
  const cls = adapterClassOf(connection);
  return Boolean(cls && cls.importsGroups() && supportsGroups(connection));
}

/** Whether the app makes changes at this connection itself. */
export function writesAutomatically(connection: Connection): boolean {
  const cls = adapterClassOf(connection);
  return Boolean(connection.enabled && connection.mode === "automatic" && cls !== null && cls.supportsWrite);
}

export function syncIntervalMinutes(connection: Connection): number {
  const value = connection.settings.sync_interval_minutes;
  let minutes = 0;
  if (typeof value === "number" && Number.isFinite(value)) minutes = Math.trunc(value);
  else if (typeof value === "string" && /^\s*[+-]?\d+\s*$/.test(value)) minutes = Number.parseInt(value, 10);
  return Math.max(minutes, 0);
}

export function isProvisioning(connection: Pick<Connection, "adapter">): boolean {
  return kindOf(connection) === AdapterKind.PROVISIONING;
}
