import { Buffer } from "node:buffer";
import process from "node:process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { provider } from "./provider.mjs";

function requireValid(value) {
  if (!value) throw new Error("Custody check failed");
}
const numeric = (id) => typeof id === "string" && /^\d{1,32}$/.test(id);

// Reject private PEMs too. createPublicKey alone can silently derive a
// public key from a private key that should never have reached this host.
export function custodians(files) {
  requireValid(files.length === 2);
  const keys = files.map((pem) => {
    requireValid(/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+-----END PUBLIC KEY-----\n?$/.test(pem));
    const key = createPublicKey(pem);
    requireValid(key.asymmetricKeyType === "ed25519");
    return key;
  });
  const fingerprints = keys.map((key) =>
    createHash("sha256")
      .update(key.export({ type: "spki", format: "der" }))
      .digest("hex"),
  );
  requireValid(fingerprints[0] !== fingerprints[1]);
  return { keys, fingerprints };
}

// The complete line, including its newline, is signed offline. Recreate
// it from the locked records instead of trusting fields supplied on stdin.
export function permit(row) {
  return (
    JSON.stringify({
      action: "Meldgrove IAM emergency passkey recovery v1",
      issuer: row.issuer,
      app: row.app,
      client: row.client,
      revision: row.revision,
      reserve: row.subject,
      actor: row.actor,
      passkey: row.passkey,
      withdraw: row.target,
      recipient: row.recipient,
      withdrawal: row.withdrawal,
      custodians: row.fingerprints,
      challenge: row.challenge,
      expires: row.deadline.toISOString(),
    }) + "\n"
  );
}

export function approvals(row, input, pins) {
  requireValid(
    row.challenge && !row.nonce && !row.closed && row.subject !== row.target && row.actor !== row.recipient,
  );
  requireValid(pins.keys.length === 2 && row.fingerprints.length === 2);
  requireValid(row.deadline.getTime() > Date.now() && row.deadline.getTime() <= Date.now() + 300_000);
  const message = permit(row);
  const lines = input.split("\n");
  requireValid(lines.length === 4 && lines[3] === "" && lines[0] + "\n" === message);
  const signatures = lines.slice(1, 3);
  requireValid(signatures[0] !== signatures[1]);
  for (const [i, key] of pins.keys.entries()) {
    const bytes = Buffer.from(signatures[i], "base64");
    requireValid(
      bytes.length === 64 &&
        bytes.toString("base64") === signatures[i] &&
        row.fingerprints[i] === pins.fingerprints[i] &&
        verify(null, Buffer.from(message), key, bytes),
    );
  }
  return signatures;
}

async function credential({ read, remove, members }, subject) {
  const path = "/v2/users/" + subject;
  const { user } = await read("GET", path);
  requireValid(
    user.userId === subject &&
      user.state === "USER_STATE_ACTIVE" &&
      user.details.resourceOwner === members &&
      numeric(members),
  );
  const { result, details } = await read("POST", path + "/passkeys/_search", {});
  requireValid(result?.length === 1 && Number(details.totalResult) === 1 && numeric(result[0].id));
  // Clear unfinished logins too. Never accept a session reported for
  // another identity or assume that a completed DELETE has propagated.
  const removed = new Set();
  for (let attempt = 0; attempt < 20; attempt++) {
    const page = await remove("POST", "/v2/sessions/search", { queries: [{ userIdQuery: { id: subject } }] });
    if (!page.sessions?.length && Number(page.details.totalResult ?? 0) === 0) return result[0].id;
    for (const session of page.sessions ?? []) {
      requireValid(numeric(session.id) && session.factors.user.id === subject);
      if (removed.has(session.id)) continue;
      await remove("DELETE", "/v2/sessions/" + session.id);
      removed.add(session.id);
    }
    await sleep(250);
  }
  throw new Error("Provider sessions remain");
}

async function audit(db, action, actor, recipient) {
  await db.query(
    `INSERT INTO iam_auditevent (actor_label,action,summary,target_type,target_id,details,created_at)
    VALUES ('operator',$1,$2,'user',$3,$4,now())`,
    ["bundled.reserve." + action, "Emergency passkey recovery: " + action, actor, { recipient }],
  );
}

// The caller commits only on complete success. Both the CLI and the SQL
// test use these statements inside a single transaction.
export async function custody(db, options) {
  const { action, subject, issuer, app, client, pins, input } = options;
  requireValid(numeric(subject) && ["arm", "request", "open", "close"].includes(action));
  if (action === "close") {
    const { rows } = await db.query("SELECT bundled_close_reserve($1,false) AS closed", [subject]);
    requireValid(rows[0].closed);
    return;
  }
  const { rows: policies } = await db.query(
    `SELECT id FROM iam_staff_revision WHERE active AND policy->>'issuer'=$1
      AND policy->>'bundled'=$2 AND policy->>'clientId'=$3 FOR SHARE`,
    [issuer, app, client],
  );
  requireValid(policies.length === 1 && numeric(client));
  await db.query("LOCK TABLE bundled_reserve IN SHARE ROW EXCLUSIVE MODE");
  const {
    rows: [stored],
  } = await db.query("SELECT * FROM bundled_reserve WHERE subject=$1 FOR UPDATE", [subject]);
  const arm = action === "arm";
  requireValid(arm ? !stored : stored && !stored.nonce && !stored.closed);
  const target = arm ? options.target : stored.target;
  requireValid(numeric(target) && subject !== target);
  const { rows } = await db.query(
    `SELECT u.id, s.subject, u.is_active, coalesce(w.revision,0) AS withdrawal
      FROM bundled_staff s JOIN iam_user u ON s.id=u.id
      JOIN bundled_accounts b ON b.user_id=u.id AND b.subject=s.subject AND b.iam_access
      LEFT JOIN bundled_revocations w ON w.issuer=s.issuer AND w.subject=s.subject
      WHERE s.issuer=$1 AND s.client=$2 AND s.subject IN ($3,$4) AND u.role='superadmin'
      AND NOT coalesce(w.pending,false)
      ORDER BY u.id FOR UPDATE OF u,b`,
    [issuer, client, subject, target],
  );
  const reserve = rows.find((row) => row.subject === subject);
  const person = rows.find((row) => row.subject === target);
  requireValid(
    rows.length === 2 &&
      reserve &&
      person?.is_active &&
      reserve.is_active === arm &&
      reserve.withdrawal === "0",
  );
  const actor = reserve.id;
  const recipient = person.id;
  const conflict = await db.query(
    `SELECT 1 WHERE EXISTS(SELECT FROM bundled_assignments WHERE subject=$1)
    OR EXISTS(SELECT FROM iam_auditevent WHERE action='bundled.access' AND target_type='user' AND target_id=$2)
    OR EXISTS(SELECT FROM bundled_reserve WHERE (actor=$3 OR recipient=$4) AND closed IS NULL)`,
    [subject, actor, recipient, actor],
  );
  requireValid(!conflict.rowCount);
  if (arm) {
    const passkey = await credential(options, subject);
    await db.query(
      `INSERT INTO bundled_reserve(subject,target,actor,recipient,passkey,fingerprints)
      VALUES ($1,$2,$3,$4,$5,$6)`,
      [subject, target, actor, recipient, passkey, pins.fingerprints],
    );
    await db.query("DELETE FROM iam_session WHERE user_id=$1", [actor]);
    await db.query("DELETE FROM bundled_codes WHERE subject=$1", [subject]);
    await db.query("UPDATE iam_user SET is_active=false WHERE id=$1", [actor]);
    // The operator alone is setting aside a verified credential. Mirror
    // this single transition before the deferred withdrawal comparison.
    const muted = await db.query(
      "UPDATE bundled_bindings SET is_active=false WHERE issuer=$1 AND id=$2 AND subject=$3 AND is_active",
      [issuer, actor, subject],
    );
    requireValid(muted.rowCount === 1);
    await audit(db, "armed", actor, recipient);
    return;
  }
  requireValid(
    actor === stored.actor &&
      recipient === stored.recipient &&
      stored.fingerprints.every((fingerprint, i) => fingerprint === pins.fingerprints[i]),
  );
  const binding = { issuer, app, client, revision: policies[0].id, withdrawal: person.withdrawal };
  if (action === "request") {
    const {
      rows: [row],
    } = await db.query(
      `UPDATE bundled_reserve SET challenge=gen_random_uuid(),
      deadline=date_trunc('milliseconds',clock_timestamp())+interval '5 minutes'
      WHERE subject=$1 AND (deadline IS NULL OR deadline<=clock_timestamp()) RETURNING *`,
      [subject],
    );
    requireValid(row);
    await audit(db, "requested", actor, recipient);
    return permit({ ...row, ...binding });
  }
  const signatures = approvals({ ...stored, ...binding }, input, pins);
  requireValid((await credential(options, subject)) === stored.passkey);
  const used = await db.query(
    `UPDATE bundled_reserve SET nonce=challenge, signatures=$2, opened=clock_timestamp(),
      opened_xid=pg_current_xact_id(), expires=deadline
      WHERE subject=$1 AND nonce IS NULL AND closed IS NULL AND deadline>clock_timestamp()`,
    [subject, signatures],
  );
  requireValid(used.rowCount === 1);
  await db.query("DELETE FROM iam_session WHERE user_id IN ($1,$2)", [actor, recipient]);
  await db.query("DELETE FROM bundled_codes WHERE subject IN ($1,$2)", [subject, target]);
  await db.query("UPDATE iam_user SET is_active=false WHERE id=$1", [recipient]);
  await db.query("UPDATE iam_user SET is_active=true WHERE id=$1", [actor]);
  await audit(db, "opened", actor, recipient);
}

async function readInput() {
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
    requireValid(input.length <= 4096);
  }
  return input;
}

if (import.meta.main) {
  let db;
  try {
    const [action, subject, target] = process.argv.slice(2);
    requireValid(process.argv.length === (action === "arm" ? 5 : 4));
    const file = (name) => readFileSync("/state/" + name, "utf8").trim();
    const issuer = process.env.ISSUER;
    const options = { action, subject, target, issuer, app: process.env.APP_URL };
    if (action !== "close") {
      options.client = process.env.OIDC_CLIENT_ID;
      options.members = process.env.MEMBERS;
      options.pins = custodians([file("custodians/1.pem"), file("custodians/2.pem")]);
      options.read = provider(issuer, file("recovery.pat"));
      options.remove = provider(issuer, file("revoker.pat"));
    }
    if (action === "open") options.input = await readInput();
    db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    await db.query("BEGIN");
    const result = await custody(db, options);
    await db.query("COMMIT");
    if (result) process.stdout.write(result);
  } catch {
    process.stderr.write(
      "Emergency operation refused. Check the identities, enrollment, approvals and time window.\n",
    );
    process.exitCode = 1;
  } finally {
    // A disconnected PostgreSQL client rolls back an unfinished transaction.
    await db?.end();
  }
}
