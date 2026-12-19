import { randomBytes } from "node:crypto";
import pg from "pg";
import { generateAuthenticationOptions, verifyAuthenticationResponse } from "@simplewebauthn/server";
import { passkeyIds } from "./provider.mjs";
import { digest, keyOwner } from "./registration.mjs";

const { ISSUER, IAM_ID, APP_URL, RECOVERY_DB } = process.env;

// Security: every removal challenge starts with this marker, and the
// verification page signs no challenge without it (verify.mjs). A script in
// the IAM page can then not have the provider's own sign-in challenge signed
// there, which would sign it in as the person. 24 bytes, so that the marker
// is a fixed start of the challenge in base64url too.
export const REMOVAL_MARKER = "meldgrove:remove-passkey";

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
  if (action === "list")
    return {
      keys: keys.map((item) => ({
        key: item.key,
        label: item.label ?? null,
        createdAt: item.created_at ?? null,
        canRemove: others(item).length > 0,
      })),
    };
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
  const rpID = new URL(ISSUER).hostname;
  if (action === "challenge") {
    const options = await generateAuthenticationOptions({
      rpID,
      challenge: Buffer.concat([Buffer.from(REMOVAL_MARKER), randomBytes(32)]),
      userVerification: "required",
      timeout: 110000,
      allowCredentials: eligible.map(({ credential }) => ({ id: credential })),
    });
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
  const other = eligible.find((item) => item.credential === assertion?.id);
  if (!pending || !other) return { denied: "proof" };
  const result = await verifyAuthenticationResponse({
    response: assertion,
    expectedOrigin: ISSUER,
    expectedTopOrigin: APP_URL,
    expectedRPID: rpID,
    expectedChallenge: pending.challenge,
    requireUserVerification: true,
    credential: { id: other.credential, publicKey: other.public_key, counter: 0 },
  }).catch(() => null);
  if (!result?.verified) return { denied: "proof" };
  await retire(...binding);
  await api("DELETE", "/v2/users/" + subject + "/passkeys/" + target.passkey);
  await db.query("DELETE FROM bundled_passkeys WHERE subject=$1 AND passkey=$2", binding);
  return { saved: true };
}
