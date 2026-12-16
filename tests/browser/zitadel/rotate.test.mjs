import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { rotateOne } from "../../../bundled/rotate.mjs";

for (const stage of ["issued", "saved", "revoked", "unexpected"]) {
  test("interrupted rotation with " + stage + " token", async (t) => {
    const root = mkdtempSync(tmpdir() + "/iam-rotate-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = root + "/machine.pat";
    writeFileSync(path, "initial", { mode: 0o600 });
    const tokens = new Map([["1", "initial"]]);
    let counter = 1;
    let interrupt = stage;
    const connect = (token) => async (method, endpoint) => {
      if (![...tokens.values()].includes(token)) throw Object.assign(new Error(), { statusCode: 401 });
      if (method === "GET") return { user: { machine: true, id: "10" } };
      if (endpoint.endsWith("/search"))
        return { result: Array.from(tokens.keys(), (id) => ({ id, userId: "10" })) };
      if (method === "POST") {
        const next = "replacement" + ++counter;
        tokens.set(String(counter), next);
        if (interrupt === "issued") throw new Error("interrupted");
        return { token: next };
      }
      assert.equal(method, "DELETE");
      if (interrupt === "saved") throw new Error("interrupted");
      assert.ok(tokens.delete(endpoint.split("/").pop()));
      if (interrupt === "revoked") throw new Error("interrupted");
    };
    const run = () =>
      rotateOne({
        path,
        token: readFileSync(path, "utf8"),
        connect,
        ready: async (fn) => assert.ok(await fn()),
        expiry: "test",
      });
    if (stage === "unexpected") {
      tokens.set("2", "unmanaged");
      await assert.rejects(run);
      assert.equal(tokens.size, 2);
      assert.equal(readFileSync(path, "utf8"), "initial");
      return;
    }
    await assert.rejects(run, /interrupted/);
    const saved = readFileSync(path, "utf8");
    assert.equal(saved, stage === "issued" ? "initial" : "replacement2");
    assert.ok([...tokens.values()].includes(saved));
    writeFileSync(path + ".new", "incomplete", { mode: 0o600 });
    interrupt = undefined;
    await run();
    assert.deepEqual([...tokens.values()], ["replacement3"]);
    assert.equal(readFileSync(path, "utf8"), "replacement3");
    assert.deepEqual(readdirSync(root), ["machine.pat"]);
  });
}
