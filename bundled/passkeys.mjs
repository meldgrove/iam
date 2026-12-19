import { randomBytes } from "node:crypto";
import pg from "pg";
import { generateAuthenticationOptions, verifyAuthenticationResponse } from "@simplewebauthn/server";
import { passkeyName } from "./passkey-name.mjs";
import { passkeyIds } from "./provider.mjs";
import { digest, keyOwner } from "./registration.mjs";

const { ISSUER, IAM_ID, APP_URL, RECOVERY_DB, HISTORY_DB } = process.env;

// These 24-byte prefixes also have fixed base64url prefixes. The login
// frame (verify.mjs) refuses to sign a provider sign-in challenge, and a
// passkey test can never authorize a removal.
export const REMOVAL_MARKER = "meldgrove:remove-passkey";
export const TEST_MARKER = "meldgrove:verify-passkey";

async function history(subject, ids) {
  if (!HISTORY_DB || !new URL(HISTORY_DB).password) return [];
  const db = new pg.Client({
    connectionString: HISTORY_DB,
    connectionTimeoutMillis: 2500,
    statement_timeout: 3000,
  });
  try {
    await db.connect();
    const { rows } = await db.query("SELECT * FROM public.bundled_passkey_history($1,$2)", [subject, ids]);
    return rows;
  } finally {
    await db.end();
  }
}

function challenge(marker, keys) {
  return generateAuthenticationOptions({
    rpID: new URL(ISSUER).hostname,
    challenge: Buffer.concat([Buffer.from(marker), randomBytes(32)]),
    userVerification: "required",
    timeout: 110000,
    allowCredentials: keys.map(({ credential }) => ({ id: credential })),
  });
}

async function match(pending, keys, assertion) {
  const item = keys.find((item) => item.credential === assertion?.id);
  if (!pending || !item) return;
  const result = await verifyAuthenticationResponse({
    response: assertion,
    expectedOrigin: ISSUER,
    expectedTopOrigin: APP_URL,
    expectedRPID: new URL(ISSUER).hostname,
    expectedChallenge: pending.challenge,
    requireUserVerification: true,
    credential: { id: item.credential, publicKey: item.public_key, counter: 0 },
  }).catch(() => null);
  if (result?.verified) return item;
}

async function testPasskey(db, subject, ownerSession, keys, assertion, begin) {
  if (begin) {
    if (!keys.length) return { denied: "service" };
    const options = await challenge(TEST_MARKER, keys);
    await db.query(
      `INSERT INTO bundled_passkey_tests (subject,owner_session,challenge,expires)
      VALUES ($1,$2,$3,clock_timestamp()+interval '2 minutes')
      ON CONFLICT(subject) DO UPDATE SET owner_session=excluded.owner_session,
        challenge=excluded.challenge,expires=excluded.expires`,
      [subject, ownerSession, options.challenge],
    );
    return { options };
  }
  const {
    rows: [pending],
  } = await db.query(
    `DELETE FROM bundled_passkey_tests WHERE subject=$1 AND owner_session=$2
     AND expires>clock_timestamp() RETURNING challenge`,
    [subject, ownerSession],
  );
  const tested = await match(pending, keys, assertion);
  return tested ? { matched: tested.key } : { denied: "proof" };
}

// Provider search can lag a successful DELETE. Retire our copy of the
// verification key *before* that call, even if the reply or outer commit
// is lost. The caller still holds the account lock. A retry can remove
// the same target but it can never authorize removal of the survivor.
async function retire(subject, passkey) {
  const journal = new pg.Client({ connectionString: RECOVERY_DB });
  try {
    await journal.connect();
    await journal.query(
      "UPDATE bundled_passkeys SET credential=NULL, public_key=NULL WHERE subject=$1 AND passkey=$2",
      [subject, passkey],
    );
  } finally {
    await journal.end();
  }
}

export async function manage(db, api, { action, subject, session, key, label, assertion }) {
  const { denied, ownerSession } = await keyOwner(
    db,
    api,
    ISSUER,
    IAM_ID,
    session,
    subject,
    action === "rename",
  );
  if (denied) return { denied };
  const ids = await passkeyIds(api, subject);
  const { rows } = await db.query(
    "SELECT * FROM bundled_passkeys WHERE subject=$1 AND passkey=ANY($2::text[])",
    [subject, ids],
  );
  const keys = ids
    .sort((a, b) => a.length - b.length || a.localeCompare(b))
    .map((passkey) => ({
      ...rows.find((row) => row.passkey === passkey),
      passkey,
      key: digest(subject + ":" + passkey),
    }));
  const others = (target) => keys.filter((item) => item !== target && item.credential && item.public_key);
  if (action === "list" || action === "testChallenge" || action === "test") {
    // Limit this lookup to active IDs after the session and subject checks.
    // An unavailable history must not block existing passkey management.
    const records = await history(subject, ids).catch(() => []);
    const entries = keys.map((item) => ({
      item,
      record: records.find((row) => row.passkey === item.passkey),
    }));
    if (action === "list")
      return {
        keys: entries.map(({ item, record }) => ({
          key: item.key,
          label: item.label ?? passkeyName(record?.aaguid),
          createdAt: item.created_at ?? record?.created_at ?? null,
          lastUsedAt: record?.last_used_at,
          canRemove: others(item).length > 0,
        })),
      };
    // Historical public keys can identify a key, but must never restore a
    // retired credential's ability to authorize removal.
    const candidates = entries
      .map(({ item, record }) => ({
        key: item.key,
        credential: record?.credential?.toString("base64url") ?? item.credential,
        public_key: record?.public_key ?? item.public_key,
      }))
      .filter((item) => item.credential && item.public_key);
    return testPasskey(db, subject, ownerSession, candidates, assertion, action === "testChallenge");
  }
  const target = keys.find((item) => item.key === key);
  if (!target) return { denied: "missing" };
  const binding = [subject, target.passkey];
  if (action === "rename") {
    if (
      typeof label !== "string" ||
      !label.trim() ||
      label.length > 80 ||
      /[\p{Cc}\p{Bidi_Control}]/u.test(label)
    )
      return { denied: "label" };
    await db.query(
      `INSERT INTO bundled_passkeys(subject,passkey,label) VALUES ($1,$2,$3)
      ON CONFLICT(subject,passkey) DO UPDATE SET label=excluded.label`,
      [...binding, label.trim()],
    );
    return { saved: true };
  }
  const eligible = others(target);
  if (!eligible.length) return { denied: "spare" };
  if (action === "challenge") {
    const options = await challenge(REMOVAL_MARKER, eligible);
    await db.query(
      `INSERT INTO bundled_removals (subject,passkey,owner_session,challenge,expires)
      VALUES ($1,$2,$3,$4,clock_timestamp()+interval '2 minutes')
      ON CONFLICT(subject) DO UPDATE SET passkey=excluded.passkey,owner_session=excluded.owner_session,
        challenge=excluded.challenge,expires=excluded.expires`,
      [...binding, ownerSession, options.challenge],
    );
    return { options };
  }
  if (action !== "remove") return { denied: "action" };
  const {
    rows: [pending],
  } = await db.query(
    `DELETE FROM bundled_removals WHERE subject=$1 AND passkey=$2
    AND owner_session=$3 AND expires>clock_timestamp() RETURNING challenge`,
    [...binding, ownerSession],
  );
  if (!(await match(pending, eligible, assertion))) return { denied: "proof" };
  await retire(...binding);
  await api("DELETE", "/v2/users/" + subject + "/passkeys/" + target.passkey);
  await db.query("DELETE FROM bundled_passkeys WHERE subject=$1 AND passkey=$2", binding);
  return { saved: true };
}
