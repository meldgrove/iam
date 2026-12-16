// Can request a retry, but cannot acknowledge a withdrawal or use the
// provider's broad user.write permission directly.
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

const { ISSUER, REVOKER_DB } = process.env;
const db = new pg.Pool({ connectionString: REVOKER_DB });
let warnAfter = 0;
function retry(path) {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath: "/withdraw/queue", method: "POST", path, signal: AbortSignal.timeout(30_000) },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

for (;;) {
  try {
    if (process.env.BUNDLED_PROVIDER) await db.query("SELECT bundled_expire_reserves()");
    const { rows } = await db.query(
      "UPDATE bundled_revocations SET attempts = attempts + 1 WHERE issuer = $1 AND pending RETURNING subject,revision",
      [ISSUER],
    );
    let failed = false;
    for (const { subject, revision } of rows) {
      const status = await retry("/" + subject + "/" + revision).catch(() => 503);
      if (status !== 204 && status !== 202) failed = true;
    }
    if (failed) throw new Error();
    if (!rows.length && warnAfter) {
      console.info("Withdrawal queue drained.");
      warnAfter = 0;
    }
  } catch {
    if (Date.now() >= warnAfter) {
      console.warn("Withdrawal pending or queue unavailable. Retrying.");
      warnAfter = Date.now() + 60_000;
    }
  }
  await sleep(2000);
}
