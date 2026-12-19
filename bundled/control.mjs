import { chmodSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import pg from "pg";
import { provider, verifiedPasskey } from "./provider.mjs";
import { manage } from "./passkeys.mjs";
import { recover } from "./recovery.mjs";
import {
  accountEmail,
  additional,
  digest,
  initial,
  limited,
  provision,
  useEmailLogin,
} from "./registration.mjs";

const { ISSUER, IAM_ID, RECOVERY_DB, MEMBERS } = process.env;
const api = provider(ISSUER, readFileSync("/recovery.pat", "utf8"));
const self = limited(16);
const emailActions = ["email", "sendEmail", "verifyEmail"];
const personal = ["add", "list", "rename", "challenge", "remove", "testChallenge", "test", ...emailActions];

async function enroll(input, resume = false) {
  const { action, session, userId, subject } = input;
  const db = new pg.Client({ connectionString: RECOVERY_DB });
  try {
    await db.connect();
    await db.query("BEGIN");
    if (personal.includes(action)) {
      let result;
      if (emailActions.includes(action))
        result = await accountEmail(
          db,
          api,
          { issuer: ISSUER, client: IAM_ID, organizationId: MEMBERS },
          input,
        );
      else if (action === "add") result = await additional(db, api, ISSUER, IAM_ID, session, subject);
      else result = await manage(db, api, input);
      await db.query("COMMIT");
      return result;
    }
    await db.query("SELECT pg_advisory_xact_lock($1::bigint)", [userId]);
    const {
      rows: [target],
    } = await db.query("SELECT * FROM bundled_candidate($1,$2,$3,$4)", [
      ISSUER,
      IAM_ID,
      digest(session),
      userId,
    ]);
    if (!target || target.subject !== subject) return { denied: "iam" };
    const { iss, sub, sid } = JSON.parse(Buffer.from(target.claims, "base64url").toString());
    if (
      iss !== ISSUER ||
      sub !== target.actor_subject ||
      !/^\d{1,32}$/.test(sid) ||
      !(await verifiedPasskey(api, sid, sub, 300000))
    )
      return { denied: "passkey" };
    let account = { subject: target.subject };
    if (!target.subject) {
      const {
        rows: [saved],
      } = await db.query(
        `SELECT p.*, EXISTS (SELECT FROM bundled_codes c WHERE c.subject=p.subject AND expires>clock_timestamp()) AS busy
           FROM bundled_provisions p WHERE user_id=$1`,
        [userId],
      );
      if (saved && (saved.email !== target.email || saved.busy)) return { denied: "pending" };
      if (saved) account = await useEmailLogin(api, MEMBERS, saved);
      else {
        if (resume) return { denied: "pending" };
        account = await provision(api, MEMBERS, target.email, target.display_name, { pending: true });
        await db.query("INSERT INTO bundled_provisions(user_id,subject,login,email) VALUES ($1,$2,$3,$4)", [
          userId,
          account.subject,
          account.login,
          target.email,
        ]);
        // Keep the subject even if challenge creation fails. Reacquire the
        // locks and check both users again before issuing anything.
        await db.query("COMMIT");
        return enroll({ action, session, userId, subject }, true);
      }
    }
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
  if (req.method !== "POST" || req.url !== "/" || !(Number(req.headers["content-length"]) <= 32768))
    return res.writeHead(400).end();
  try {
    const input = await json(req);
    const { action, session, userId, subject } = input;
    if (
      ![...personal, "enroll", "recover", "confirm"].includes(action) ||
      typeof session !== "string" ||
      (!/^[\w-]{43}$/.test(session) &&
        !(personal.includes(action) && /^my-access:[a-f0-9]{64}$/.test(session)))
    )
      return res.writeHead(400).end();
    // A settings refresh may overlap a change. Bound reads globally and
    // keep the one-change-per-account limit while waiting for the SQL lock.
    const result = personal.includes(action)
      ? await self(action === "list" || action === "email" ? Symbol() : String(subject), () => enroll(input))
      : action === "enroll"
        ? await enroll({ action, session, userId, subject })
        : await recover({ session, subject, confirm: action === "confirm" }, true);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  } catch (e) {
    console.warn("Credential operation refused", e.code ?? e.name);
    res.writeHead(409).end();
  }
}).listen(socket, () => chmodSync(socket, 0o666));
