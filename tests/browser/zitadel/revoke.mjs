// Single pilot worker. The queue survives process restarts. Only this process
// holds the dedicated provider manager token, and it serves no HTTP requests.
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { provider } from "./provider.mjs";

const { ISSUER, REVOKER_DB } = process.env;
const db = new pg.Pool({ connectionString: REVOKER_DB });
const api = provider(ISSUER, readFileSync("/revoke.pat", "utf8"));

async function withdraw(subject) {
  const path = "/v2/users/" + subject;
  const inactive = async () => (await api("GET", path)).user.state === "USER_STATE_INACTIVE";
  if (!(await inactive())) await api("POST", path + "/deactivate", {});
  if (!(await inactive())) return false;
  // Drain a page per round, including incomplete logins. A lost response
  // is safe to retry because the next round starts with a fresh read.
  const result = await api("POST", "/v2/sessions/search", {
    queries: [{ userIdQuery: { id: subject } }],
  });
  for (const session of result.sessions ?? []) {
    if (session.factors.user.id !== subject || !/^\d+$/.test(session.id)) return false;
    await api("DELETE", "/v2/sessions/" + session.id);
  }
  return !result.sessions?.length && Number(result.details.totalResult ?? 0) === 0;
}

for (;;) {
  try {
    const { rows } = await db.query(
      "UPDATE pilot_revocations SET attempts = attempts + 1 WHERE issuer = $1 AND pending RETURNING subject,revision",
      [ISSUER],
    );
    for (const { subject, revision } of rows) {
      try {
        if (await withdraw(subject))
          await db.query(
            "UPDATE pilot_revocations SET pending=false WHERE issuer=$1 AND subject=$2 AND revision=$3",
            [ISSUER, subject, revision],
          );
      } catch {
        console.warn("Provider withdrawal pending. Retrying.");
      }
    }
  } catch {
    console.warn("Withdrawal queue unavailable. Retrying.");
  }
  await sleep(2000);
}
