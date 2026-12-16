import { chmodSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { provider, verifiedPasskey } from "./provider.mjs";
const api = provider(process.env.ISSUER, readFileSync("/sessions.pat", "utf8"));
const socket = "/reader/check";
rmSync(socket, { force: true });
createServer(async (req, res) => {
  try {
    if (req.method !== "POST" || req.url !== "/" || !(Number(req.headers["content-length"]) <= 4096))
      return res.writeHead(400).end();
    const { sid, sub, fresh } = await json(req);
    if (![sid, sub].every((x) => typeof x === "string" && /^\d{1,32}$/.test(x)))
      return res.writeHead(400).end();
    const active = await verifiedPasskey(api, sid, sub, fresh ? 300000 : 43200000);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ active }));
  } catch {
    res.writeHead(503).end();
  }
}).listen(socket, () => chmodSync(socket, 0o666));
