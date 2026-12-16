import assert from "node:assert/strict";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { provider } from "./provider.mjs";

// All consumers are stopped, and the bootstrap owner has already retired.
// A replacement must identify the same machine before the old key is revoked.
export async function rotate({ issuer, port, run, inspector, expiry, ready }) {
  for (const file of [
    "keys/login/login.pat",
    "enroll/submit.pat",
    "status/sessions.pat",
    "revoker.pat",
    "recovery.pat",
    ...(inspector ? [null] : []),
  ]) {
    const path = file && run + "/" + file;
    const token = path ? readFileSync(path, "utf8").trim() : inspector;
    const old = provider(issuer, token, port);
    const me = "/auth/v1/users/me";
    const { user } = await old("GET", me);
    assert.ok(user.machine && /^\d+$/.test(user.id));
    const { result } = await old("POST", "/v2/users/pats/search", {
      filters: [{ userIdFilter: { id: user.id } }],
    });
    assert.ok(result?.length === 1 && result[0].userId === user.id);
    const prefix = "/v2/users/" + user.id + "/pats";
    const { token: next } = await old("POST", prefix, { expirationDate: expiry });
    assert.ok(next && next !== token);
    const current = provider(issuer, next, port);
    await ready(async () => (await current("GET", me)).user.id === user.id);
    if (path) {
      writeFileSync(path + ".new", next, { mode: 0o600, flag: "wx", flush: true });
      renameSync(path + ".new", path);
    } else inspector = next;
    await current("DELETE", prefix + "/" + result[0].id);
    await ready(async () => {
      await assert.rejects(old("GET", me), { statusCode: 401 });
      return (await current("GET", me)).user.id === user.id;
    });
  }
  console.log("Rotated service credentials. Every previous token returned 401.");
  return inspector;
}
