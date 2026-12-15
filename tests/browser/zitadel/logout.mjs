import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { text } from "node:stream/consumers";
import { createRemoteJWKSet, jwtVerify } from "jose";
import pg from "pg";

const event = "http://schemas.openid.net/event/backchannel-logout";
export async function verify(token, keys, issuer, audience) {
  const { payload: p, protectedHeader } = await jwtVerify(token, keys, {
    issuer,
    audience,
    algorithms: ["RS256"],
    requiredClaims: ["iat", "exp", "jti", "sid", "sub", "events"],
    maxTokenAge: 300,
  });
  const marker = p.events?.[event];
  if (
    (protectedHeader.typ && !["JWT", "logout+jwt"].includes(protectedHeader.typ)) ||
    ![p.sid, p.sub].every((v) => typeof v === "string" && /^\d{1,32}$/.test(v)) ||
    typeof p.jti !== "string" ||
    !p.jti ||
    p.jti.length > 255 ||
    p.nonce !== undefined ||
    !marker ||
    typeof marker !== "object" ||
    Array.isArray(marker) ||
    Object.keys(marker).length
  )
    throw new Error("Invalid event");
  return p;
}

if (import.meta.main) {
  const issuer = process.env.ISSUER;

  const keys = createRemoteJWKSet(new URL(issuer + "/oauth/v2/keys"));
  let recipients;
  function clients() {
    return (recipients ??= new Map(
      JSON.parse(readFileSync("/logout/clients.json", "utf8")).map(({ app, client, password }) => [
        "/" + app,
        {
          client,
          db: new pg.Pool({
            host: app + "-db.example.invalid",
            database: process.env.PILOT_DB,
            user: "pilot_logout",
            password,
            connectionTimeoutMillis: 3000,
          }),
        },
      ]),
    ));
  }

  createServer(
    { key: readFileSync("/logout/key.pem"), cert: readFileSync("/logout/ca.crt") },
    async (req, res) => {
      try {
        const recipient = clients().get(req.url);
        if (
          !recipient ||
          req.method !== "POST" ||
          req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded" ||
          req.headers["transfer-encoding"] ||
          !(Number(req.headers["content-length"]) <= 16384)
        )
          return res.writeHead(400).end();
        const tokens = new URLSearchParams(await text(req)).getAll("logout_token");
        if (tokens.length !== 1) return res.writeHead(400).end();
        const { sid, jti } = await verify(tokens[0], keys, issuer, recipient.client);
        await recipient.db.query("SELECT pilot_logout($1,$2)", [sid, jti]);
        res.writeHead(200).end();
      } catch (error) {
        console.warn("Logout refused", error.code ?? error.name);
        res.writeHead(error.code?.startsWith("ERR_J") || error.message === "Invalid event" ? 400 : 503).end();
      }
    },
  ).listen(8443);
}
