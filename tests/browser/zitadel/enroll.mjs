// One outstanding handoff in this disposable installation. This process has
// no administrative roles, no session API and no access to the operator's files.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import pg from "pg";
import { provider } from "./provider.mjs";

const issuer = process.env.ISSUER;
const submit = provider(issuer, readFileSync("/run/enroll/submit.pat", "utf8"));
const handoff = "/run/enroll/pending.json";
let pending;

// A new approval can invalidate a pending code or an in-memory ticket even
// before its new handoff file arrives. Serialize the entire provider submission
// with that decision, including after an enrollment server restart.
async function withHandoff(grant, action) {
  const match = /^\/v2\/users\/(\d{1,32})\/passkeys\/(\d{1,32})$/.exec(grant.path);
  if (!match) throw new Error();
  const db = new pg.Client({ connectionString: process.env.ENROLL_DB });
  try {
    await db.connect();
    await db.query("BEGIN");
    const { rows } = await db.query("SELECT bundled_handoff($1,$2,$3) AS valid", [
      issuer,
      match[1],
      match[2],
    ]);
    if (!rows[0].valid || !(Date.now() < grant.until)) throw new Error();
    await action();
    await db.query("COMMIT");
  } finally {
    await db.end();
  }
}

createServer(async (req, res) => {
  res.setHeader("cache-control", "no-store");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader(
    "content-security-policy",
    "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  function deny() {
    res.writeHead(403).end();
  }
  if (req.method === "GET" && (req.url === "/enroll" || req.url === "/enroll.js")) {
    const page = req.url === "/enroll";
    res.setHeader("content-type", page ? "text/html; charset=utf-8" : "text/javascript");
    return res.end(readFileSync(page ? "/enroll.html" : "/page.mjs"));
  }
  if (
    req.method !== "POST" ||
    req.headers.origin !== issuer ||
    req.headers["content-type"] !== "application/json" ||
    !(Number(req.headers["content-length"]) <= 32768)
  )
    return deny();
  try {
    const body = await json(req);
    if (req.url === "/enroll/start") {
      const file = readFileSync(handoff, "utf8");
      const grant = JSON.parse(file);
      if (
        Date.now() >= grant.until ||
        typeof body.code !== "string" ||
        createHash("sha256").update(body.code).digest("hex") !== grant.hash
      )
        return deny();
      const ticket = randomBytes(32).toString("base64url");
      await withHandoff(grant, () => {
        if (readFileSync(handoff, "utf8") !== file) throw new Error();
        unlinkSync(handoff);
        pending = { ticket, grant };
      });
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ ticket, options: grant.options, remaining: grant.until - Date.now() }));
    }
    if (req.url !== "/enroll/finish" || !pending || body.ticket !== pending.ticket) return deny();
    const { grant } = pending;
    pending = undefined;
    await withHandoff(grant, () => {
      if (existsSync(handoff)) throw new Error();
      return submit("POST", grant.path, {
        publicKeyCredential: body.credential,
        passkeyName: "Pilot passkey",
      });
    });
    res.writeHead(204).end();
  } catch {
    deny();
  }
}).listen(8080);
