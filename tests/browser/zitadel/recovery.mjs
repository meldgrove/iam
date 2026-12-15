// One invocation per decision. No HTTP listener, bearer token in arguments,
// or caller-selected provider route. A denial never returns a challenge.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { challenge, provider } from "./provider.mjs";

const { ISSUER, IAM_ID, RECOVERY_DB } = process.env;
const db = new pg.Client({ connectionString: RECOVERY_DB });
const api = provider(ISSUER, readFileSync("/recovery.pat", "utf8"));
const numeric = (id) => typeof id === "string" && /^\d{1,32}$/.test(id);

async function recover({ session, subject }) {
  if (!numeric(subject) || typeof session !== "string" || !/^[\w-]{43}$/.test(session))
    return { denied: "cookie" };
  await db.connect();
  await db.query("BEGIN");
  const { rows } = await db.query("SELECT * FROM pilot_approve($1,$2,$3,$4)", [
    ISSUER,
    IAM_ID,
    createHash("sha256").update(session).digest("hex"),
    subject,
  ]);
  if (rows.length !== 1) return { denied: "iam" };
  if (rows[0].claims === null) return { denied: "consumed" };
  const { actor_subject: actor, claims } = rows[0];
  const { iss, sub, sid } = JSON.parse(Buffer.from(claims, "base64url").toString());
  if (iss !== ISSUER || sub !== actor || !numeric(sid)) return { denied: "identity" };
  const path = "/v2/users/" + subject;
  const state = async () => (await api("GET", path)).user.state;
  const keys = async () => (await api("POST", path + "/passkeys/_search", {})).result ?? [];
  if ((await state()) !== "USER_STATE_INACTIVE") return { denied: "target" };
  const open = await api("POST", "/v2/sessions/search", { queries: [{ userIdQuery: { id: subject } }] });
  if (open.sessions?.length || Number(open.details.totalResult ?? 0) !== 0) return { denied: "target" };
  const original = await keys();
  if (original.length !== 1 || !numeric(original[0].id)) return { denied: "target" };

  // A fresh passkey on a different device cannot vouch for this IAM cookie.
  const proof = (await api("GET", "/v2/sessions/" + sid)).session;
  const { user, webAuthN } = proof.factors;
  const age = Date.now() - Date.parse(webAuthN?.verifiedAt);
  if (
    proof.id !== sid ||
    user.id !== actor ||
    webAuthN?.userVerified !== true ||
    !(age >= 0 && age < 300_000)
  )
    return { denied: "passkey" };

  // Keep the IAM locks through key replacement. Consume the approval
  // even on a provider error. Never retry an ambiguous operation.
  try {
    await api("DELETE", path + "/passkeys/" + original[0].id);
    await waitFor(async () => (await keys()).length === 0);
    await api("POST", path + "/reactivate", {});
    await waitFor(async () => (await state()) === "USER_STATE_ACTIVE");
    return await challenge(api, ISSUER, subject);
  } finally {
    await db.query("COMMIT");
  }
}

async function waitFor(check) {
  for (let n = 0; n < 40; n++) {
    if (await check()) return;
    await sleep(250);
  }
  throw new Error("Provider state did not converge");
}

try {
  const grant = await recover(await json(process.stdin));
  process.stdout.write(JSON.stringify(grant));
} catch (error) {
  console.error("Recovery failed", error.code ?? error.name);
  process.exitCode = 1;
} finally {
  await db.end();
}
