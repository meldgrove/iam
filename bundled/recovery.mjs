// One decision per invocation. No HTTP listener, bearer token in arguments,
// or caller-selected provider route. A denial never returns a challenge.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { issue } from "./registration.mjs";
import { challenge, provider, verifiedPasskey } from "./provider.mjs";

const { ISSUER, IAM_ID, RECOVERY_DB } = process.env;

const numeric = (id) => typeof id === "string" && /^\d{1,32}$/.test(id);
const hash = (value) => createHash("sha256").update(value).digest("hex");

// Keep the IAM locks in db, but commit the deletion allowlist, consumed proof
// and invalidation of the old handoff BEFORE any provider write. A crash can
// roll back a new challenge, never the record of which keys may be removed.
async function approve(binding, actor, proof, originals) {
  const journal = new pg.Client({ connectionString: RECOVERY_DB });
  try {
    await journal.connect();
    await journal.query("BEGIN");
    const recorded = await journal.query(
      `INSERT INTO bundled_recoveries (issuer, subject, revision, target, approved_by, original_ids)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (issuer, subject, revision)
       DO UPDATE SET issued_at = NULL
       WHERE bundled_recoveries.target = excluded.target AND bundled_recoveries.confirmed_at IS NULL
         AND bundled_recoveries.original_ids = excluded.original_ids
       RETURNING replacement`,
      [...binding, actor, originals],
    );
    if (recorded.rowCount !== 1) throw new Error("Recovery changed");
    // Retain the last issued ID for confirmation if the provider accepted
    // a submission just before a crash. Clearing issued_at blocks handoff.
    await journal.query(
      `INSERT INTO bundled_recovery_attempts (issuer, subject, revision, approved_by, proof_hash, supersedes)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [...binding.slice(0, 3), actor, proof, recorded.rows[0].replacement],
    );
    await journal.query("COMMIT");
  } finally {
    await journal.end();
  }
}

export async function recover(input, handoff = false) {
  const db = new pg.Client({ connectionString: RECOVERY_DB });
  try {
    return await decide(db, input, handoff);
  } finally {
    await db.end();
  }
}

async function decide(db, { session, subject, confirm = false }, handoff) {
  if (
    typeof confirm !== "boolean" ||
    !numeric(subject) ||
    typeof session !== "string" ||
    !/^[\w-]{43}$/.test(session)
  )
    return { denied: "cookie" };
  await db.connect();
  await db.query("BEGIN");
  const { rows } = await db.query("SELECT * FROM bundled_approve($1,$2,$3,$4)", [
    ISSUER,
    IAM_ID,
    hash(session),
    subject,
  ]);
  if (rows.length !== 1) return { denied: "iam" };
  const { actor, actor_subject: approver, claims, target, revision } = rows[0];
  const { iss, sub, sid } = JSON.parse(Buffer.from(claims, "base64url").toString());
  if (iss !== ISSUER || sub !== approver || !numeric(sid)) return { denied: "identity" };
  const binding = [ISSUER, subject, revision, target];
  const where = "issuer=$1 AND subject=$2 AND revision=$3 AND target=$4";
  const { rows: history } = await db.query("SELECT * FROM bundled_recoveries WHERE " + where, binding);
  const previous = history[0];
  // Every issuance needs an unused provider session. A second IAM cookie
  // backed by the same SSO session is not a new passkey assertion.
  const proof = hash(sid);
  let lastApproval;
  if (!confirm) {
    const { rows } = await db.query(
      `SELECT bool_or(proof_hash=$4) AS used,
        max(approved_at) FILTER (WHERE subject=$2 AND revision=$3) AS latest
       FROM bundled_recovery_attempts WHERE issuer=$1`,
      [ISSUER, subject, revision, proof],
    );
    if (previous?.confirmed_at || rows[0].used) return { denied: "consumed" };
    lastApproval = rows[0].latest;
  }

  const api = provider(ISSUER, readFileSync("/recovery.pat", "utf8"));
  if (!(await verifiedPasskey(api, sid, approver, 300_000, lastApproval))) return { denied: "passkey" };

  const decision = await replaceKeys({
    api,
    issuer: ISSUER,
    subject,
    previous,
    confirm,
    record: (originals) => approve(binding, actor, proof, originals),
  });
  if (decision.denied) return decision;
  if (confirm) {
    await db.query(
      `UPDATE bundled_recoveries SET confirmed_at=clock_timestamp(), confirmed_by=$5
       WHERE ${where} AND confirmed_at IS NULL`,
      [...binding, actor],
    );
  } else {
    const issued = await db.query(
      `UPDATE bundled_recoveries SET replacement=$5, issued_at=clock_timestamp()
       WHERE ${where} AND confirmed_at IS NULL`,
      [...binding, decision.passkeyId],
    );
    if (issued.rowCount !== 1) throw new Error("Recovery changed");
  }
  const result = handoff && !confirm ? { code: await issue(db, subject, decision) } : decision;
  await db.query("COMMIT");
  return result;
}

export async function replaceKeys({ api, issuer, subject, previous, confirm, record }) {
  const path = "/v2/users/" + subject;
  const state = async () => (await api("GET", path)).user.state;
  async function keys() {
    // v4.22 lists only verified keys. Reject a partial list before deleting any.
    const { result = [], details } = await api("POST", path + "/passkeys/_search", {});
    const ids = result.map(({ id }) => id);
    if (
      !ids.every(numeric) ||
      ids.length !== Number(details.totalResult ?? 0) ||
      new Set(ids).size !== ids.length
    )
      throw new Error("Incomplete provider key list");
    return ids;
  }
  const status = await state();
  const active = status === "USER_STATE_ACTIVE";
  if (confirm) {
    // A lost submission response and a lost confirmation response are both
    // safe to reconcile. The enrollment server never declares a key verified.
    if (!active || !previous?.replacement) return { denied: "target" };
    const ready = await waitFor(async () => {
      const current = await keys();
      return current.length === 1 && current[0] === previous.replacement;
    });
    return ready ? { confirmed: previous.replacement } : { denied: "target" };
  }

  if (status !== "USER_STATE_INACTIVE" && !(active && previous)) return { denied: "target" };
  const open = await api("POST", "/v2/sessions/search", { queries: [{ userIdQuery: { id: subject } }] });
  if (open.sessions?.length || Number(open.details.totalResult ?? 0) !== 0) return { denied: "target" };
  const current = await keys();
  const originals = previous?.original_ids ?? current;
  // A withdrawn account can have no keys after an abandoned replacement.
  // An empty deletion list never permits deleting a newly discovered key.
  if (current.some((id) => !originals.includes(id)) || (active && current.length))
    return { denied: "target" };

  await record(originals);
  for (const id of current) await api("DELETE", path + "/passkeys/" + id);
  if (!(await waitFor(async () => (await keys()).length === 0))) return { denied: "target" };
  if (!active) {
    await api("POST", path + "/reactivate", {});
    if (!(await waitFor(async () => (await state()) === "USER_STATE_ACTIVE"))) return { denied: "target" };
  }
  // The provider replaces a pending (unverified) challenge on registration.
  // Never DELETE the last challenge ID. It might already be a real key.
  const grant = await challenge(api, issuer, subject);
  // Exclusions come from the provider's registration state. A completed
  // submission may be there before it appears in the passkey search.
  if (
    !numeric(grant.passkeyId) ||
    grant.passkeyId === previous?.replacement ||
    originals.includes(grant.passkeyId) ||
    grant.options.excludeCredentials?.length ||
    (await keys()).length
  )
    return { denied: "target" };
  return grant;
}

async function waitFor(check) {
  for (let n = 0; n < 40; n++) {
    if (await check()) return true;
    await sleep(250);
  }
  return false;
}

if (import.meta.main) {
  try {
    const grant = await recover(await json(process.stdin));
    process.stdout.write(JSON.stringify(grant));
  } catch (error) {
    console.error("Recovery failed", error.code ?? error.name);
    process.exitCode = 1;
  }
}
