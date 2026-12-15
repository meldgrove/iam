import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { json } from "node:stream/consumers";
import pg from "pg";
import { provider } from "./provider.mjs";

const { READER_DB, PILOT_TOKEN, ISSUER, IAM_ID } = process.env;
const db = new pg.Pool({ connectionString: READER_DB });
const api = provider(ISSUER, readFileSync("/status/sessions.pat", "utf8"));
const clients = JSON.parse(readFileSync("/status/clients.json", "utf8"));

function accepts(req, token) {
  const expected = Buffer.from("Bearer " + token);
  const auth = Buffer.from(req.headers.authorization ?? "");
  return auth.length === expected.length && timingSafeEqual(auth, expected);
}

// Never infer a grant from a group in a token, a name or an email address.
async function status(req, client) {
  const { issuer, client_id, sub, sid } = await json(req);
  if (
    issuer !== ISSUER ||
    client_id !== client.client ||
    typeof sub !== "string" ||
    !/^\d{1,32}$/.test(sub) ||
    !Object.hasOwn(client.subjects, sub)
  )
    return { active: false };
  const { rows } = await db.query(
    "SELECT version FROM pilot_access WHERE issuer=$1 AND client=$2 AND subject=$3",
    [ISSUER, IAM_ID, sub],
  );
  if (!rows.length) return { active: false };
  if (sid !== undefined) {
    if (typeof sid !== "string" || !/^\d{1,32}$/.test(sid)) return { active: false };
    // An ended session is a denial, even inside a client's outage grace.
    const { session } = await api("GET", "/v2/sessions/" + sid).catch((error) => {
      if (error.statusCode === 404) return {};
      throw error;
    });
    if (session?.factors?.user?.id !== sub || !session.factors.webAuthN?.userVerified)
      return { active: false };
  }
  return { issuer, client_id, sub, active: true, revision: rows[0].version, ...client.subjects[sub] };
}

// This host exists only on the private Compose network. No published port.
createServer(
  {
    key: readFileSync("/status/key.pem"),
    cert: readFileSync("/status/ca.crt"),
  },
  async (req, res) => {
    res.setHeader("cache-control", "no-store");
    if (
      req.method !== "POST" ||
      req.headers["transfer-encoding"] ||
      Number(req.headers["content-length"] ?? 0) > 4096
    )
      return res.writeHead(403).end();
    const reply = (value) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    try {
      if (req.url === "/pilot/access" && accepts(req, PILOT_TOKEN)) {
        const { rows } = await db.query(
          "SELECT subject, version FROM pilot_access WHERE issuer = $1 AND client = $2",
          [ISSUER, IAM_ID],
        );
        return reply({
          issuer: ISSUER,
          subjects: Object.fromEntries(rows.map(({ subject, version }) => [subject, version])),
        });
      }
      const client = clients.find(({ token }) => accepts(req, token));
      if (!client || req.url !== "/pilot/status" || !(Number(req.headers["content-length"]) <= 4096))
        return res.writeHead(403).end();
      return reply(await status(req, client));
    } catch {
      res.writeHead(503).end();
    }
  },
).listen(Number(process.env.PORT));
