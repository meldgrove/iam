import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import pg from "pg";
import { decodeAttestationObject, parseAuthenticatorData } from "@simplewebauthn/server/helpers";
import { provider } from "./provider.mjs";
import { passkeyName } from "./passkey-name.mjs";
import { digest, random } from "./registration.mjs";

const issuer = process.env.ISSUER;
const pool = new pg.Pool({ connectionString: process.env.ENROLL_DB });
const submit = provider(issuer, readFileSync("/submit.pat", "utf8"));
createServer(async (req, res) => {
  res.setHeader("cache-control", "no-store");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-content-type-options", "nosniff");
  if (req.method === "GET" && req.url === "/enroll/verify") {
    const app = new URL(process.env.APP_URL).origin;
    res.setHeader(
      "content-security-policy",
      "default-src 'none'; script-src 'self'; frame-ancestors " +
        app +
        "; base-uri 'none'; form-action 'none'",
    );
    res.setHeader("content-type", "text/html; charset=utf-8");
    return res.end(
      `<!doctype html><title>Verify a passkey</title><script src="/enroll/verify.js" data-app="${app}"></script>`,
    );
  }
  if (req.method === "GET" && req.url === "/enroll/verify.js") {
    res.setHeader("content-type", "text/javascript");
    return res.end(readFileSync(new URL("./verify.mjs", import.meta.url)));
  }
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
    if (!start) {
      try {
        const label = typeof body.label === "string" ? body.label.trim() : "";
        if (label.length > 80 || /[\p{Cc}\p{Bidi_Control}]/u.test(label)) throw new Error();
        // Take both fields from the actual attestation sent to ZITADEL,
        // never from separate, caller-supplied public key or ID fields.
        const credential = body.credential;
        const attestation = decodeAttestationObject(
          Buffer.from(credential.response.attestationObject, "base64url"),
        );
        const { credentialID, credentialPublicKey, aaguid } = parseAuthenticatorData(
          attestation.get("authData"),
        );
        const id = Buffer.from(credentialID).toString("base64url");
        if (id !== credential.id || id !== credential.rawId || !credentialPublicKey) throw new Error();
        await submit("POST", "/v2/users/" + item.subject_id + "/passkeys/" + item.key_id, {
          publicKeyCredential: credential,
          passkeyName: "Meldgrove passkey",
        });
        const saved = await db.query("SELECT bundled_save_key($1,$2,$3,$4,$5) AS saved", [
          item.subject_id,
          item.key_id,
          id,
          Buffer.from(credentialPublicKey),
          label || passkeyName(aaguid, credential),
        ]);
        if (!saved.rows[0].saved) throw new Error();
      } catch {
        failed = true;
      }
    }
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
