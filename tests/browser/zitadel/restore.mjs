import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { create, digest, ledger, syncDirectory } from "./restore-ledger.mjs";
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
  vault,
  writers,
} from "./stack.mjs";

const stores = ["iam", "hub", "provider", ...clients];
const database = (app) => app + "-db.example.invalid";
function restored(app, query) {
  return sql(app, "\\connect pilot_restore\n" + query);
}

// Record the actual assignments, withdrawal revisions and recovery history
// outside the seven backups. Never seal a pending withdrawal or recovery.
const authorization = `
  SELECT jsonb_build_object(
    'staff', (SELECT jsonb_agg(to_jsonb(s) || jsonb_build_object('role', u.role) ORDER BY s.issuer, s.subject)
              FROM bundled_staff s JOIN iam_user u USING (id)),
    'reserve', (SELECT jsonb_agg(p ORDER BY subject) FROM bundled_reserve p),
    'withdrawals', (SELECT jsonb_agg(r ORDER BY issuer, subject) FROM bundled_revocations r),
    'recoveries', (SELECT jsonb_agg(r ORDER BY issuer, subject, revision) FROM bundled_recoveries r),
    'attempts', (SELECT jsonb_agg(a ORDER BY attempt) FROM bundled_recovery_attempts a))
  WHERE NOT EXISTS (SELECT FROM bundled_reserve WHERE opened IS NOT NULL AND closed IS NULL)
    AND NOT EXISTS (SELECT FROM bundled_revocations WHERE pending)
    AND NOT EXISTS (SELECT FROM bundled_recoveries WHERE confirmed_at IS NULL)`;

function manifest(generation, dumps) {
  const digests = stores.map((app, index) => {
    const bytes = dumps[index];
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error("Incomplete backup");
    return [app, digest(bytes)];
  });
  return JSON.stringify({ generation, digests });
}

function stopped() {
  assert.deepEqual(
    compose(["ps", "--services", "--status", "running"]).split("\n").sort(),
    stores.map(database).sort(),
  );
}

function capture(name) {
  compose(["stop", "-t", "8", ...writers]);
  stopped();
  const state = sql("iam", authorization);
  assert.ok(state);
  const dir = vault + "/" + name;
  mkdirSync(dir, { mode: 0o700 });
  const generation = randomUUID();
  const dumps = stores.map((app) => {
    sql(app, `CREATE TABLE pilot_snapshot AS SELECT '${generation}'::uuid AS generation`);
    const bytes = compose(
      ["exec", "-T", database(app), "sh", "-ec", "pg_dump -U postgres -Fc postgres 2>/dev/null"],
      undefined,
      true,
    );
    sql(app, "DROP TABLE pilot_snapshot");
    create(dir + "/" + app, bytes);
    return bytes;
  });
  const proof = manifest(generation, dumps);
  create(dir + "/manifest", proof);
  syncDirectory(dir);
  syncDirectory(vault);
  stopped();
  ledger(vault, "seal", name, proof, state);
}

function claim(name, source = name) {
  const dir = vault + "/" + source;
  const proof = readFileSync(dir + "/manifest", "utf8");
  const { generation } = JSON.parse(proof);
  const dumps = stores.map((app) => readFileSync(dir + "/" + app));
  if (manifest(generation, dumps) !== proof) throw new Error("Backup differs from manifest");
  const state = ledger(vault, "claim", name, proof);
  assert.ok(state);
  return { generation, dumps, state };
}

function restore(name) {
  stopped();
  // Consume approval before any writer can reopen. Feed exactly the bytes
  // checked above to pg_restore. Never reopen a path or reuse a destination.
  const { generation, dumps, state } = claim(name);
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
  assert.ok(restored("iam", authorization) === state, "Restored authorization differs from the ledger");
}

// Take a real, coherent backup while the member still has the lost key,
// live sessions and an OAuth grant. Continue on the original databases.
export async function saveEarlier(sub) {
  assert.match(sub, /^\d{1,32}$/);
  const { result } = await api("POST", "/v2/users/" + sub + "/passkeys/_search", {});
  assert.equal(result?.length, 1);
  capture("earlier");
  const active = sql(
    "iam",
    `
    SELECT s.is_active AND EXISTS (SELECT FROM iam_session WHERE user_id = s.id)
    FROM bundled_staff s WHERE s.issuer = '${issuer}' AND s.subject = '${sub}'`,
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
  // The original stores also need a durable claim before reopening.
  stopped();
  claim("earlier");
  assert.throws(() => claim("earlier"), /No current approval/);
  await resume();
}

function refuseUnsafeSets() {
  assert.throws(() => claim("latest", "earlier"), /No current approval/);
  const trust = vault + "/trust";
  renameSync(trust, trust + ".held");
  assert.throws(() => claim("latest"), /No current approval/);
  renameSync(trust + ".held", trust);
  const current = trust + "/current";
  renameSync(current, current + ".held");
  assert.throws(() => claim("latest"), /No current approval/);
  create(current, "corrupt");
  assert.throws(() => claim("latest"), /No current approval/);
  // Even the exact prior approval together with its matching set cannot
  // override the durable receipt left before writers resumed last time.
  copyFileSync(trust + "/earlier.spent", current);
  assert.throws(() => claim("earlier"), /No current approval/);
  renameSync(current + ".held", current);
  syncDirectory(trust);
  syncDirectory(vault);

  const dir = vault + "/latest/";
  renameSync(dir + "manifest", dir + "held");
  assert.throws(() => claim("latest"), { code: "ENOENT" });
  renameSync(dir + "held", dir + "manifest");
  const proof = readFileSync(dir + "manifest", "utf8");
  const { generation } = JSON.parse(proof);
  for (const app of stores) {
    renameSync(dir + app, dir + "held");
    assert.throws(() => claim("latest"), { code: "ENOENT" });
    copyFileSync(vault + "/earlier/" + app, dir + app);
    assert.throws(() => claim("latest"), /Backup differs/);
    const mixed = stores.map((store) => readFileSync(dir + store));
    writeFileSync(dir + "manifest", manifest(generation, mixed));
    assert.throws(() => claim("latest"), /No current approval/);
    writeFileSync(dir + "manifest", proof, { flush: true });
    renameSync(dir + "held", dir + app);
  }
  syncDirectory(dir);
  stopped();
  console.log("Refused stale, mixed and incomplete backups, rewritten manifests and replayed approvals.");
}

// Final step. Keep public traffic and all consumers stopped throughout recovery.
export async function verifyRestore(sub, replacementKey) {
  assert.match(sub, /^\d{1,32}$/);
  capture("latest");
  // A missing sessions table or an empty restore could otherwise look
  // like successful withdrawal. Compare what each stopped app retained.
  const count = "SELECT count(*) FROM sessions";
  const sessionsBefore = clients.map((app) => sql(app, count));

  refuseUnsafeSets();
  restore("latest");
  assert.throws(() => claim("latest"), /No current approval/);
  assert.deepEqual(
    clients.map((app) => restored(app, count)),
    sessionsBefore,
  );

  const inactive = restored(
    "iam",
    `
    SELECT NOT s.is_active AND NOT r.pending AND r.revision >= 2
      AND NOT EXISTS (SELECT FROM iam_session WHERE user_id = s.id)
      AND NOT EXISTS (SELECT FROM bundled_access WHERE subject = s.subject)
    FROM bundled_staff s JOIN bundled_revocations r USING (issuer, subject)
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
  await startRestoredProvider(async () => {
    const path = "/v2/users/" + sub;
    assert.equal((await api("GET", path)).user.state, "USER_STATE_INACTIVE");
    const { sessions } = await api("POST", "/v2/sessions/search", {
      queries: [{ userIdQuery: { id: sub } }],
    });
    assert.equal((sessions ?? []).length, 0);
    const { result } = await api("POST", path + "/passkeys/_search", {});
    assert.ok(result?.length === 1 && result[0].id === replacementKey);
  });
  assert.equal(
    sql("provider", "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = 'pilot_restore')"),
    "t",
  );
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
      FROM pg_stat_activity WHERE usename = 'bundled_reader'`,
    );
    return reader === "t";
  });
  console.log(
    "Matched seven restored snapshots. The member stayed disabled and the lost key stayed deleted.",
  );
}
