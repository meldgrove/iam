import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { api, clients, compose, issuer, ready, sql, startApps, startRestoredProvider } from "./stack.mjs";

const stores = ["iam", "hub", "provider", ...clients];
function restored(app, query) {
  return sql(app, "\\connect pilot_restore\n" + query);
}

// Only the disposable clusters. Keep dumps in the database containers'
// tmpfs. A second run must fail at createdb, never write over a previous copy.
function copy(app) {
  compose([
    "exec",
    "-T",
    app + "-db.example.invalid",
    "sh",
    "-ec",
    `umask 077
    dir=$(mktemp -d /var/lib/postgresql/withdrawal.XXXXXXXX)
    pg_dump -U postgres -Fc -f "$dir/backup" postgres 2>/dev/null
    createdb -U postgres -T template0 pilot_restore
    pg_restore -U postgres --single-transaction -d pilot_restore "$dir/backup" 2>/dev/null`,
  ]);
  return restored(app, "SELECT generation FROM pilot_snapshot");
}

function requireSet(generation, stamps) {
  if (stamps.length !== stores.length || !stamps.every((stamp) => stamp === generation))
    throw new Error("Mixed or incomplete restore");
}

// Final step. Keep public traffic and all consumers stopped throughout recovery.
export async function verifyRestore(sub, replacementKey) {
  assert.match(sub, /^\d{1,32}$/);
  compose([
    "stop",
    "-t",
    "8",
    "proxy",
    ...clients,
    "iam",
    "hub",
    "access",
    "revoker",
    "login",
    "enroll",
    "provider.example.invalid",
  ]);
  const generation = randomUUID();
  for (const app of stores)
    sql(app, `CREATE TABLE pilot_snapshot AS SELECT '${generation}'::uuid AS generation`);
  // A missing sessions table or an empty restore could otherwise look
  // like successful withdrawal. Compare what each stopped app retained.
  const count = "SELECT count(*) FROM sessions";
  const sessionsBefore = clients.map((app) => sql(app, count));
  const stamps = stores.map(copy);
  assert.throws(() => requireSet(generation, stamps.with(1, randomUUID())), /Mixed/);
  requireSet(generation, stamps);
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
    return current && current !== previous;
  });
  console.log(
    "Matched seven restored snapshots. The member stayed disabled and the lost key stayed deleted.",
  );
}
