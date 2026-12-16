import { chmodSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import pg from "pg";
import { provider, verifiedPasskey } from "./provider.mjs";
import { recover } from "./recovery.mjs";
import { digest, initial, provision } from "./registration.mjs";

const { ISSUER, IAM_ID, RECOVERY_DB, MEMBERS } = process.env;
const api = provider(ISSUER, readFileSync("/recovery.pat", "utf8"));

async function enroll({ session, userId }) {
  const db = new pg.Client({ connectionString: RECOVERY_DB });
  try {
    await db.connect();
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock($1::bigint)", [userId]);
    const {
      rows: [target],
    } = await db.query("SELECT * FROM bundled_candidate($1,$2,$3,$4)", [
      ISSUER,
      IAM_ID,
      digest(session),
      userId,
    ]);
    if (!target) return { denied: "iam" };
    const { iss, sub, sid } = JSON.parse(Buffer.from(target.claims, "base64url").toString());
    if (
      iss !== ISSUER ||
      sub !== target.actor_subject ||
      !/^\d{1,32}$/.test(sid) ||
      !(await verifiedPasskey(api, sid, sub, 300000))
    )
      return { denied: "passkey" };
    const account = target.subject
      ? { subject: target.subject }
      : await provision(api, MEMBERS, target.email, target.display_name);
    const code = await initial(db, api, ISSUER, account.subject);
    await db.query("COMMIT");
    return { ...account, code };
  } finally {
    await db.end();
  }
}

const socket = "/control/actions";
rmSync(socket, { force: true });
createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/" || !(Number(req.headers["content-length"]) <= 4096))
    return res.writeHead(400).end();
  try {
    const { action, session, userId, subject } = await json(req);
    if (!["enroll", "recover", "confirm"].includes(action)) return res.writeHead(400).end();
    const result =
      action === "enroll"
        ? await enroll({ session, userId })
        : await recover({ session, subject, confirm: action === "confirm" }, true);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  } catch (e) {
    console.warn("Credential operation refused", e.code ?? e.name);
    res.writeHead(409).end();
  }
}).listen(socket, () => chmodSync(socket, 0o666));
