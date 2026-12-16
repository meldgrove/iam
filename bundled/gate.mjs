import { createServer } from "node:http";
import { readFileSync, rmSync } from "node:fs";
import pg from "pg";
import { provider } from "./provider.mjs";

const { ISSUER, GATE_DB } = process.env;
const db = new pg.Pool({ connectionString: GATE_DB });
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

// The only input is a queue key on a private Unix socket. Nothing supplied
// by the caller selects a provider method, URL, credential or request body.

const socket = "/withdraw/queue";
rmSync(socket, { force: true });
createServer(async (req, res) => {
  const match = /^\/(\d{1,32})\/(\d{1,19})$/.exec(req.url);
  if (
    req.method !== "POST" ||
    !match ||
    req.headers["transfer-encoding"] ||
    req.headers["content-length"] !== "0"
  )
    return res.writeHead(403).end();
  const [, subject, revision] = match;
  const connection = await db.connect().catch(() => null);
  if (!connection) return res.writeHead(503).end();
  try {
    await connection.query("BEGIN");
    const args = [ISSUER, subject, revision];
    const filter = "issuer=$1 AND subject=$2 AND revision=$3 AND pending";
    const pending = await connection.query(
      "SELECT FROM bundled_revocations WHERE " + filter + " FOR UPDATE SKIP LOCKED",
      args,
    );
    if (!pending.rowCount) {
      await connection.query("ROLLBACK");
      return res.writeHead(403).end();
    }
    const done = await withdraw(subject);
    if (done) await connection.query("UPDATE bundled_revocations SET pending=false WHERE " + filter, args);
    await connection.query("COMMIT");
    res.writeHead(done ? 204 : 202).end();
  } catch {
    await connection.query("ROLLBACK").catch(() => {});
    res.writeHead(503).end();
  } finally {
    connection.release();
  }
}).listen(socket);
