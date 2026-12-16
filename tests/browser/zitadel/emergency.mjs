import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { issuer, sql } from "./stack.mjs";

// Simulate two separate offline custodians. Only their public keys and
// signatures enter the verifier. There is no web or provider admin route.
const custodians = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")];
const trusted = custodians.map(({ publicKey }) => publicKey);
function message({ subject, target, nonce, expires }) {
  return Buffer.from(
    JSON.stringify({ issuer, subject, target, nonce, expires, reason: "lost administrator passkey" }),
  );
}

export function reserve(subject, target) {
  for (const id of [subject, target]) assert.match(id, /^\d{1,32}$/);
  assert.notEqual(subject, target);
  assert.equal(
    sql(
      "iam",
      `INSERT INTO bundled_reserve(subject,target,actor,recipient)
    SELECT a.subject,t.subject,a.id,t.id FROM bundled_staff a JOIN bundled_staff t USING (issuer,client)
    WHERE a.subject='${subject}' AND NOT a.is_active AND t.subject='${target}' AND t.is_active RETURNING true`,
    ),
    "t",
  );
}

function activate({ subject, target, nonce, expires }, signatures) {
  for (const id of [subject, target]) assert.match(id, /^\d{1,32}$/);
  assert.match(nonce, /^[a-f0-9-]{36}$/);
  const bytes = message({ subject, target, nonce, expires });
  if (
    !Number.isSafeInteger(expires) ||
    expires <= Date.now() ||
    expires > Date.now() + 300000 ||
    signatures.length !== trusted.length ||
    !trusted.every((key, index) => verify(null, bytes, key, signatures[index]))
  )
    return false;
  const proof = signatures.map((s) => s.toString("hex"));
  return (
    sql(
      "iam",
      `WITH approval AS (
    UPDATE bundled_reserve SET nonce='${nonce}',expires=to_timestamp(${expires}/1000.0),
      signatures=ARRAY['${proof[0]}','${proof[1]}'], opened=clock_timestamp()
    WHERE subject='${subject}' AND target='${target}' AND nonce IS NULL
      AND to_timestamp(${expires}/1000.0)>clock_timestamp()
    RETURNING subject,actor
  ) UPDATE iam_user SET is_active=true
    WHERE NOT is_active AND role='superadmin' AND (oidc_subject,id) IN (SELECT subject,actor FROM approval)
    RETURNING true`,
    ) === "t"
  );
}

export function unlock(subject, target) {
  const permit = { subject, target, nonce: randomUUID(), expires: Date.now() + 300000 };
  const approve = (data) => custodians.map(({ privateKey }) => sign(null, message(data), privateKey));
  const signatures = approve(permit);
  const expired = { ...permit, expires: Date.now() - 1 };
  assert.equal(activate(expired, approve(expired)), false);
  assert.equal(activate({ ...permit, target: subject }, signatures), false);
  assert.equal(activate(permit, signatures.slice(0, 1)), false);
  assert.equal(activate(permit, [signatures[0], signatures[0]]), false);
  assert.equal(activate(permit, signatures), true);
  assert.equal(activate(permit, signatures), false);
  return () => {
    assert.equal(
      sql(
        "iam",
        `BEGIN;
      UPDATE bundled_reserve SET closed=clock_timestamp() WHERE subject='${subject}' AND closed IS NULL;
      DELETE FROM iam_session WHERE user_id IN (SELECT id FROM bundled_staff WHERE subject='${subject}');
      UPDATE iam_user SET is_active=false WHERE oidc_subject='${subject}' RETURNING true;
      COMMIT;`,
      ),
      "t",
    );
    assert.equal(activate(permit, signatures), false);
  };
}
