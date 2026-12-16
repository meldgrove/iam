import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import pg from "pg";
import { provider } from "./provider.mjs";
import { digest, random } from "./registration.mjs";

const issuer = process.env.ISSUER;
const pool = new pg.Pool({ connectionString: process.env.ENROLL_DB });
const submit = provider(issuer, readFileSync("/submit.pat", "utf8"));
createServer(async (req, res) => {
  res.setHeader("cache-control", "no-store");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader(
    "content-security-policy",
    "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  const deny = () => res.writeHead(403).end();
  if (req.method === "GET" && ["/enroll", "/enroll.js"].includes(req.url)) {
    const page = req.url === "/enroll";
    res.setHeader("content-type", page ? "text/html; charset=utf-8" : "text/javascript");
    return res.end(readFileSync(new URL(page ? "./enroll.html" : "./page.mjs", import.meta.url)));
  }
  const start = req.url === "/enroll/start";
  if (
    req.method !== "POST" ||
    (!start && req.url !== "/enroll/finish") ||
    req.headers.origin !== issuer ||
    req.headers["content-type"] !== "application/json" ||
    !(Number(req.headers["content-length"]) <= 32768)
  )
    return deny();
  let db;
  try {
    const body = await json(req);
    const secret = start ? body.code : body.ticket;
    if (typeof secret !== "string" || !/^[-\w]{43}$/.test(secret)) return deny();
    const ticket = start ? random() : null;
    db = await pool.connect();
    await db.query("BEGIN");
    const {
      rows: [item],
    } = await db.query("SELECT * FROM bundled_step($1,$2)", [digest(secret), ticket && digest(ticket)]);
    if (!item) throw new Error();
    // Keep the subject lock through submission. Consume a ticket on errors too.
    let failed = false;
    if (!start)
      await submit("POST", "/v2/users/" + item.subject_id + "/passkeys/" + item.key_id, {
        publicKeyCredential: body.credential,
        passkeyName: "Meldgrove passkey",
      }).catch(() => {
        failed = true;
      });
    await db.query("COMMIT");
    if (failed) return deny();
    if (!start) return res.writeHead(204).end();
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ ticket, options: item.creation, remaining: item.remaining }));
  } catch {
    await db?.query("ROLLBACK").catch(() => {});
    deny();
  } finally {
    db?.release();
  }
}).listen(8080);
