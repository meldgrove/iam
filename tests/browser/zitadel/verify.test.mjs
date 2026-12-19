import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { REMOVAL_MARKER, TEST_MARKER } from "../../../bundled/passkeys.mjs";

test("the verification page signs only the marked challenge for the requested action", async () => {
  const app = "https://iam.example.invalid";
  const posted = [];
  const signed = [];
  let receive;
  const parent = {
    postMessage: (data, target) => posted.push({ data: JSON.parse(JSON.stringify(data)), target }),
  };
  // The page as the browser runs it: bundled/verify.mjs in the hidden frame at the login host.
  vm.runInNewContext(readFileSync(new URL("../../../bundled/verify.mjs", import.meta.url), "utf8"), {
    btoa,
    document: { currentScript: { dataset: { app } } },
    parent,
    PublicKeyCredential: { parseRequestOptionsFromJSON: (options) => options },
    navigator: {
      credentials: {
        get: async ({ publicKey }) => {
          signed.push(publicKey.challenge);
          return { toJSON: () => ({ id: "key" }) };
        },
      },
    },
    addEventListener: (_type, listener) => (receive = listener),
  });
  const ask = async (options, origin = app, source = parent, type = "verify-removal") => {
    posted.length = 0;
    await receive({ origin, source, data: { type, options } });
    return posted[0];
  };
  const removal = Buffer.concat([Buffer.from(REMOVAL_MARKER), randomBytes(32)]).toString("base64url");
  assert.deepEqual(await ask({ challenge: removal }), {
    data: { type: "removal-proof", assertion: { id: "key" } },
    target: app,
  });
  // What a script in the IAM page would send to sign in as the person: the provider's sign-in challenge.
  const refused = { data: { type: "removal-proof" }, target: app };
  assert.deepEqual(await ask({ challenge: randomBytes(32).toString("base64url") }), refused);
  assert.deepEqual(await ask({ challenge: removal.slice(1) }), refused);
  assert.deepEqual(await ask({}), refused);
  assert.deepEqual(await ask(undefined), refused);
  assert.equal(await ask({ challenge: removal }, "https://elsewhere.example.invalid"), undefined);
  assert.equal(await ask({ challenge: removal }, app, {}), undefined);
  const check = (challenge) => ask({ challenge }, app, parent, "verify-test");
  const verification = Buffer.concat([Buffer.from(TEST_MARKER), randomBytes(32)]).toString("base64url");
  assert.deepEqual(await ask({ challenge: verification }), refused);
  for (const challenge of [removal, randomBytes(32).toString("base64url")])
    assert.deepEqual(await check(challenge), { data: { type: "test-proof" }, target: app });
  assert.deepEqual(await check(verification), {
    data: { type: "test-proof", assertion: { id: "key" } },
    target: app,
  });
  assert.deepEqual(signed, [removal, verification]);
  // The marker is a fixed start of the challenge as the page compares it.
  assert.equal(Buffer.from(REMOVAL_MARKER).toString("base64url"), btoa(REMOVAL_MARKER));
  assert.ok(removal.startsWith(btoa(REMOVAL_MARKER)));
});
