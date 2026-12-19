import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { REMOVAL_MARKER } from "../../../bundled/passkeys.mjs";

test("the verification page signs a removal challenge and no other", async () => {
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
  const ask = async (options, origin = app, source = parent) => {
    posted.length = 0;
    await receive({ origin, source, data: { type: "verify-removal", options } });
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
  assert.deepEqual(signed, [removal]);
  // The marker is a fixed start of the challenge as the page compares it.
  assert.equal(Buffer.from(REMOVAL_MARKER).toString("base64url"), btoa(REMOVAL_MARKER));
  assert.ok(removal.startsWith(btoa(REMOVAL_MARKER)));
});
