import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import { verify } from "./logout.mjs";

test("logout requires the exact issuer, client, signature, session and recent event", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const issuer = "https://login.example.invalid";
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: issuer,
    aud: "iam",
    sub: "31",
    sid: "97",
    jti: "123",
    iat: now,
    exp: now + 900,
    events: { "http://schemas.openid.net/event/backchannel-logout": {} },
  };
  const token = (overrides, key = privateKey) =>
    new SignJWT({ ...claims, ...overrides }).setProtectedHeader({ alg: "RS256", typ: "JWT" }).sign(key);
  const check = async (overrides, key) => verify(await token(overrides, key), publicKey, issuer, "iam");
  assert.equal((await check({})).sid, claims.sid);
  await assert.rejects(check({}, (await generateKeyPair("RS256")).privateKey));
  for (const change of [
    { aud: "hub" },
    { iss: issuer + "/second" },
    { exp: now - 1 },
    { iat: now - 301 },
    { iat: now + 60 },
    { events: {} },
    { sid: undefined },
    { jti: "" },
    { nonce: "unexpected" },
  ]) {
    await assert.rejects(check(change));
  }
});
