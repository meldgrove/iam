import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  api,
  clients,
  compose,
  issuer,
  ready,
  resume,
  sql,
  startApps,
  startRestoredProvider,
  writers,
} from "./stack.mjs";

const stores = ["iam", "hub", "provider", ...clients];
const database = (app) => app + "-db.example.invalid";
function restored(app, query) {
  return sql(app, "\\connect pilot_restore\n" + query);
}

// Only the trusted pilot runner holds the current approval. A backup can
// carry its own matching manifest and still predate a withdrawal.
let approved;
let earlier;
function manifest(generation, dumps) {
  if (dumps.length !== stores.length) throw new Error("Incomplete backup");
  const digests = stores.map((app, index) => {
    const bytes = dumps[index];
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error("Incomplete backup");
    return [app, createHash("sha256").update(bytes).digest("hex")];
  });
  return JSON.stringify({ generation, digests });
}

function capture() {
  compose(["stop", "-t", "8", ...writers]);
  assert.deepEqual(
    compose(["ps", "--services", "--status", "running"]).split("\n").sort(),
    stores.map(database).sort(),
  );
  const generation = randomUUID();
  const dumps = stores.map((app) => {
    sql(app, `CREATE TABLE pilot_snapshot AS SELECT '${generation}'::uuid AS generation`);
    const bytes = compose(
      ["exec", "-T", database(app), "sh", "-ec", "pg_dump -U postgres -Fc postgres 2>/dev/null"],
      undefined,
      true,
    );
    sql(app, "DROP TABLE pilot_snapshot");
    return bytes;
  });
  approved = manifest(generation, dumps);
  return { generation, dumps, proof: approved };
}

function restore({ generation, dumps, proof }) {
  if (!approved || proof !== approved) throw new Error("No current approval");
  if (manifest(generation, dumps) !== approved) throw new Error("Backup differs from approval");
  // Consume approval before any writer can reopen. Feed exactly the bytes
  // checked above to pg_restore. Never reopen a path or reuse a destination.
  approved = undefined;
  for (const [index, app] of stores.entries()) {
    compose(
      [
        "exec",
        "-T",
        database(app),
        "sh",
        "-ec",
        `createdb -U postgres -T template0 pilot_restore </dev/null
         pg_restore -U postgres --single-transaction -d pilot_restore 2>/dev/null`,
      ],
      dumps[index],
      true,
    );
    assert.equal(restored(app, "SELECT generation FROM pilot_snapshot"), generation);
  }
}

// Take a real, coherent backup while the member still has the lost key,
// live sessions and an OAuth grant. Continue on the original databases.
export async function saveEarlier(sub) {
  assert.match(sub, /^\d{1,32}$/);
  const { result } = await api("POST", "/v2/users/" + sub + "/passkeys/_search", {});
  assert.equal(result?.length, 1);
  earlier = capture();
  const active = sql(
    "iam",
    `
    SELECT s.is_active AND EXISTS (SELECT FROM iam_session WHERE user_id = s.id)
    FROM pilot_staff s WHERE s.issuer = '${issuer}' AND s.subject = '${sub}'`,
  );
  assert.equal(active, "t");
  const granted = sql(
    "hub",
    `
    SELECT u.role IS NOT NULL AND EXISTS (SELECT FROM sessions WHERE user_id = u.id)
      AND EXISTS (SELECT FROM oauth_grants WHERE user_id = u.id AND revoked_at IS NULL)
    FROM users u WHERE u.directory_id = '${sub}'`,
  );
  assert.equal(granted, "t");
  await reopen();
  assert.throws(() => restore(earlier), /No current approval/);
}

// Reopening the original stores invalidates even the newest approval.
async function reopen() {
  approved = undefined;
  await resume();
}

// Final step. Keep public traffic and all consumers stopped throughout recovery.
export async function verifyRestore(sub, replacementKey) {
  assert.match(sub, /^\d{1,32}$/);
  const latest = capture();
  // A missing sessions table or an empty restore could otherwise look
  // like successful withdrawal. Compare what each stopped app retained.
  const count = "SELECT count(*) FROM sessions";
  const sessionsBefore = clients.map((app) => sql(app, count));

  assert.equal(manifest(earlier.generation, earlier.dumps), earlier.proof);
  assert.throws(() => restore(earlier), /No current approval/);
  assert.throws(() => restore({ ...latest, proof: undefined }), /No current approval/);
  assert.throws(() => restore({ ...latest, dumps: latest.dumps.slice(1) }), /Incomplete backup/);
  for (const [index, stale] of earlier.dumps.entries()) {
    const mixed = latest.dumps.with(index, stale);
    assert.throws(() => restore({ ...latest, dumps: mixed }), /Backup differs/);
    const forged = manifest(latest.generation, mixed);
    assert.throws(() => restore({ ...latest, dumps: mixed, proof: forged }), /No current approval/);
  }
  console.log("Refused stale, incomplete and mixed backups, including a rewritten manifest.");
  restore(latest);
  assert.throws(() => restore(latest), /No current approval/);
  assert.deepEqual(
    clients.map((app) => restored(app, count)),
    sessionsBefore,
  );

  const inactive = restored(
    "iam",
    `
    SELECT NOT s.is_active AND NOT r.pending AND r.revision >= 2
      AND NOT EXISTS (SELECT FROM iam_session WHERE user_id = s.id)
      AND NOT EXISTS (SELECT FROM pilot_access WHERE subject = s.subject)
    FROM pilot_staff s JOIN pilot_revocations r USING (issuer, subject)
    WHERE s.issuer = '${issuer}' AND s.subject = '${sub}'`,
  );
  assert.equal(inactive, "t");
  const ended = restored(
    "hub",
    `
    SELECT u.role IS NULL AND u.role_source IS NULL
      AND NOT (r.value->'subjects' ? u.directory_id)
      AND NOT EXISTS (SELECT FROM sessions WHERE user_id = u.id)
      AND NOT EXISTS (SELECT FROM oauth_requests WHERE user_id = u.id)
      AND (SELECT bool_and(revoked_at IS NOT NULL) FROM oauth_grants WHERE user_id = u.id)
      AND (SELECT bool_and(revoked_at IS NOT NULL) AND count(DISTINCT kind) = 2
           FROM credentials WHERE user_id = u.id)
    FROM users u JOIN settings r ON r.key = 'iam_pilot_roster'
    WHERE r.value->>'issuer' = '${issuer}' AND u.directory_id = '${sub}'`,
  );
  assert.equal(ended, "t");

  // Query the restored projections through ZITADEL using the original master key.
  await startRestoredProvider();
  assert.equal(
    sql("provider", "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = 'pilot_restore')"),
    "t",
  );
  const path = "/v2/users/" + sub;
  assert.equal((await api("GET", path)).user.state, "USER_STATE_INACTIVE");
  const { sessions } = await api("POST", "/v2/sessions/search", { queries: [{ userIdQuery: { id: sub } }] });
  assert.equal((sessions ?? []).length, 0);
  const { result } = await api("POST", path + "/passkeys/_search", {});
  assert.ok(result?.length === 1 && result[0].id === replacementKey);
  // The restored roster may still be within its grace period. Require a
  // new successful read from the restored IAM database before testing access.
  const snapshot = () => restored("hub", "SELECT updated_at FROM settings WHERE key='iam_pilot_roster'");
  const previous = snapshot();
  assert.ok(previous);
  startApps();
  await ready(() => {
    const current = snapshot();
    if (!current || current === previous) return false;
    const reader = sql(
      "iam",
      `
      SELECT count(*) > 0 AND bool_and(datname = 'pilot_restore')
      FROM pg_stat_activity WHERE usename = 'pilot_reader'`,
    );
    return reader === "t";
  });
  console.log(
    "Matched seven restored snapshots. The member stayed disabled and the lost key stayed deleted.",
  );
}
