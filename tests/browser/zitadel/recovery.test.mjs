import assert from "node:assert/strict";
import { test } from "node:test";
import { verifiedPasskey } from "../../../bundled/provider.mjs";
import { replaceKeys } from "../../../bundled/recovery.mjs";

test("retry after a lost response at each provider write keeps the original deletion list", async () => {
  const subject = "100";
  const path = "/v2/users/" + subject;
  let active = false;
  let keys = ["11", "12"];
  let previous;
  let challenge = 20;
  let approvals = 0;
  let visible = true;
  async function api(method, route) {
    if (method === "GET" && route === path)
      return { user: { state: active ? "USER_STATE_ACTIVE" : "USER_STATE_INACTIVE" } };
    if (route === "/v2/sessions/search") return { details: {} };
    if (route === path + "/passkeys/_search") {
      const result = visible ? keys.map((id) => ({ id })) : [];
      return { details: { totalResult: String(result.length) }, result };
    }

    assert.deepEqual(previous.original_ids, ["11", "12"]);
    if (method === "DELETE") {
      assert.equal(route, path + "/passkeys/" + keys[0]);
      keys.shift();
    } else if (route === path + "/reactivate") {
      assert.deepEqual(keys, []);
      assert.equal(active, false);
      active = true;
    } else {
      assert.equal(route, path + "/passkeys");
      assert.ok(active);
      // The first registration succeeded but its reply never arrived.
      if (++challenge > 21)
        return {
          passkeyId: String(challenge),
          publicKeyCredentialCreationOptions: {
            publicKey: { excludeCredentials: keys.map((id) => ({ id })) },
          },
        };
    }
    throw new Error("Lost response");
  }
  function attempt(confirm = false) {
    return replaceKeys({
      api,
      subject,
      issuer: "https://login.example.invalid",
      previous,
      confirm,
      record(original_ids) {
        approvals++;
        previous ??= { original_ids };
      },
    });
  }

  for (let n = 0; n < 4; n++) await assert.rejects(attempt(), /Lost response/);
  const grant = await attempt();
  assert.equal(grant.passkeyId, "22");
  assert.equal(approvals, 5);
  previous.replacement = grant.passkeyId;
  keys = [grant.passkeyId];

  // Even if search lags behind a successful submission, never hand out
  // another challenge. Confirm the original response once search catches up.
  visible = false;
  assert.deepEqual(await attempt(), { denied: "target" });
  visible = true;
  assert.deepEqual(await attempt(), { denied: "target" });
  assert.deepEqual(await attempt(true), { confirmed: "22" });
  assert.deepEqual(keys, ["22"]);
});

test("an ended, stale, reused or mismatched passkey proof cannot authorize recovery", async () => {
  const now = Date.now();
  const stamp = (offset) => new Date(now + offset).toISOString();
  const assertion = { userVerified: true, verifiedAt: stamp(-1000) };
  const check = (proof, after) =>
    verifiedPasskey(
      async () => ({
        session: {
          id: "41",
          expirationDate: stamp(60000),
          factors: { user: { id: "42" }, webAuthN: assertion },
          ...proof,
        },
      }),
      "41",
      "42",
      300_000,
      after,
    );
  assert.equal(await check({}), true);
  assert.equal(await check({}, new Date(now)), false);
  for (const proof of [
    { id: "40" },
    { expirationDate: stamp(0) },
    { factors: { user: { id: "1" }, webAuthN: assertion } },
    ...[{ verifiedAt: stamp(-300000) }, { verifiedAt: stamp(60000) }, { userVerified: false }].map(
      (overrides) => ({ factors: { user: { id: "42" }, webAuthN: { ...assertion, ...overrides } } }),
    ),
  ])
    assert.equal(await check(proof), false);
  const refused = (statusCode) =>
    verifiedPasskey(
      async () => {
        throw Object.assign(new Error(), { statusCode });
      },
      "41",
      "42",
      300_000,
    );
  assert.equal(await refused(404), false);
  await assert.rejects(refused(503), { statusCode: 503 });
});
