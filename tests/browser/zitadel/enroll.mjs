// One outstanding handoff in this disposable installation. This process has
// no administrative roles, no session API and no access to the operator's files.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { provider } from "./provider.mjs";

const issuer = process.env.ISSUER;
const submit = provider(issuer, readFileSync("/run/enroll/submit.pat", "utf8"));
const handoff = "/run/enroll/pending.json";
let pending;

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
      const grant = JSON.parse(readFileSync(handoff, "utf8"));
      if (
        Date.now() >= grant.until ||
        typeof body.code !== "string" ||
        createHash("sha256").update(body.code).digest("hex") !== grant.hash
      )
        return deny();
      // Consume before replying. Cancellation or process restart requires new approval.
      unlinkSync(handoff);
      const ticket = randomBytes(32).toString("base64url");
      pending = { ticket, grant };
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ ticket, options: grant.options }));
    }
    if (req.url !== "/enroll/finish" || !pending || body.ticket !== pending.ticket) return deny();
    const { grant } = pending;
    pending = undefined;
    if (Date.now() >= grant.until || existsSync(handoff)) return deny();
    await submit("POST", grant.path, { publicKeyCredential: body.credential, passkeyName: "Pilot passkey" });
    res.writeHead(204).end();
  } catch {
    deny();
  }
}).listen(8080);
