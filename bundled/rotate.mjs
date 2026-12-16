import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  readdirSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { provider } from "./provider.mjs";
import { digest } from "./registration.mjs";

export function replace(path, text) {
  const tmp = path + ".new";
  // A stopped process can leave an incomplete write. Only the renamed file counts.
  rmSync(tmp, { force: true });
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx", flush: true });
  renameSync(tmp, path);
  const dir = openSync(dirname(path), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

// Each dedicated machine starts with exactly one credential. While all consumers
// are stopped, record its id and fingerprint before requesting the next one.
// On interruption the file on disk remains authoritative, even after rename.
export async function rotateOne({ path, token, connect, ready, expiry }) {
  const old = connect(token);
  const me = "/auth/v1/users/me";
  const { user } = await old("GET", me);
  assert.ok(user.machine && /^\d+$/.test(user.id));
  const prefix = "/v2/users/" + user.id + "/pats";
  async function ids(api) {
    const { result } = await api("POST", "/v2/users/pats/search", {
      filters: [{ userIdFilter: { id: user.id } }],
    });
    assert.ok(result?.length && result.every((p) => p.userId === user.id && /^\d+$/.test(p.id)));
    return result.map((p) => p.id);
  }
  const journal = path && path + ".rotation";
  const listed = await ids(old);
  if (journal && existsSync(journal)) {
    const record = JSON.parse(readFileSync(journal, "utf8"));
    assert.ok(record.user === user.id && /^\d+$/.test(record.id) && /^[a-f0-9]{64}$/.test(record.hash));
    const renamed = digest(token) !== record.hash;
    const keep = listed.filter((id) => (id !== record.id) === renamed);
    assert.ok(listed.length <= 2 && keep.length === 1);
    const spare = listed.find((id) => id !== keep[0]);
    if (spare) await old("DELETE", prefix + "/" + spare);
    await ready(async () => (await ids(old)).join() === keep[0]);
  } else assert.equal(listed.length, 1);
  const [id, extra] = await ids(old);
  assert.ok(id && !extra);
  if (journal) replace(journal, JSON.stringify({ user: user.id, id, hash: digest(token) }));
  const { token: next } = await old("POST", prefix, { expirationDate: expiry });
  assert.ok(next && next !== token);
  const current = connect(next);
  await ready(async () => (await current("GET", me)).user.id === user.id);
  await ready(async () => {
    const both = await ids(current);
    return both.length === 2 && both.includes(id);
  });
  if (path) replace(path, next);
  await current("DELETE", prefix + "/" + id);
  await ready(async () => {
    await assert.rejects(old("GET", me), { statusCode: 401 });
    const final = await ids(current);
    return final.length === 1 && final[0] !== id;
  });
  if (journal) rmSync(journal);
  return next;
}

export async function rotate({ issuer, port, run, inspector, expiry, ready }) {
  for (const file of [
    "keys/login/login.pat",
    "enroll/submit.pat",
    "status/sessions.pat",
    "revoker.pat",
    "recovery.pat",
    ...(existsSync(run + "/registration")
      ? readdirSync(run + "/registration")
          .filter((name) => /^(hub|crm|helpdesk|event|backup)\.pat$/.test(name))
          .map((name) => "registration/" + name)
      : []),
    ...(inspector ? [null] : []),
  ]) {
    const path = file && run + "/" + file;
    const token = path ? readFileSync(path, "utf8").trim() : inspector;
    const connect = (value) => provider(issuer, value, port);
    const next = await rotateOne({ path, token, connect, ready, expiry });
    if (!path) inspector = next;
  }
  console.log("Rotated service credentials. Every previous token returned 401.");
  return inspector;
}
