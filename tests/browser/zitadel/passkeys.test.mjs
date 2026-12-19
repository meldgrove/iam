import assert from "node:assert/strict";
import { test } from "node:test";
import { passkeyName } from "../../../bundled/passkey-name.mjs";

test("provider names are suggestions, never guesses from a hidden model or a phone", () => {
  const unknown = Buffer.alloc(16);
  const usb = { authenticatorAttachment: "cross-platform", response: { transports: ["usb", "nfc"] } };
  assert.equal(passkeyName(Buffer.from("ProtonPassProton")), "Proton Pass");
  assert.equal(passkeyName(Buffer.from("2fc0579f811347eab116bb5a8db9202a", "hex")), "YubiKey 5");
  assert.equal(passkeyName(unknown, usb), "Security key");
  assert.equal(passkeyName(unknown, { ...usb, response: { transports: ["hybrid"] } }), null);
  assert.equal(passkeyName(unknown), null);
  assert.equal(passkeyName(null), null);
});
