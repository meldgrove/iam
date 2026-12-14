import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { config, overrideConfigForTests, resetConfigForTests } from "../config";
import { q } from "../db/tx";
import { nativeArtifacts, nativeCredentials, nativeDeliveries } from "../db/schema";
import { makePerson, makeUser, useEngineFixtures } from "../test/fixtures";
import { authenticate, beginAuthentication, beginEnrollment, register } from "./passkeys";
import { createProvider, matchesLogoutSession } from "./provider";
import { seal, open } from "./crypto";
import { changeIdentity, enrollPerson } from "./enrollment";
import { browserActive, Store } from "./store";
import { loginServer, status } from "./login";
import { once } from "node:events";
import { request } from "node:http";
import * as directory from "./directory";
import { watchAccess } from "./notifications";
import { nativeAccount } from "./directory";
import { runNative } from "../cli/native";

const secret = () => randomBytes(32).toString("base64url");
const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" });
const keys = Buffer.from(JSON.stringify([{ ...privateKey, kid: "test", alg: "RS256", use: "sig" }])).toString(
  "base64url",
);

describe("passkey issuer", () => {
  useEngineFixtures();
  beforeEach(() => {
    overrideConfigForTests({
      IAM_NATIVE: true,
      oidcEnabled: true,
      NATIVE_SECRET: secret(),
      NATIVE_SIGNING_KEYS: keys,
      oidcIssuer: "https://login.example.invalid",
      oidcIssuerConfigured: "https://login.example.invalid",
      APP_URL: "https://iam.example.invalid",
      OIDC_CLIENT_ID: "iam",
      OIDC_CLIENT_SECRET: secret(),
    });
  });
  afterEach(resetConfigForTests);
  it("survives a restart without publishing a private signing key or allowing an unknown client", async () => {
    const metadata = await createProvider().Client.find("iam");
    expect(metadata?.redirectUris).toEqual(["https://iam.example.invalid/oidc/callback/"]);
    expect(metadata?.grantTypes).toEqual(["authorization_code"]);
    expect(await createProvider().Client.find("unregistered")).toBeUndefined();
    const ciphertext = seal("Session:one", { credential: "private" });
    expect(() => open("Session:two", ciphertext)).toThrow();
    expect(open("Session:one", ciphertext)).toEqual({ credential: "private" });
  });
  it("does not add an absent client to the session during browser sign-out", () => {
    const provider = createProvider();
    const session = new provider.Session();
    session.accountId = "person";
    session.ensureClientContainer("current");
    const sid = session.authorizations!.current!.sid;
    expect(matchesLogoutSession(session, "current", { sub: "person", sid })).toBe(true);
    expect(matchesLogoutSession(session, "previous", { sub: "person", sid: "old" })).toBe(false);
    expect(Object.keys(session.authorizations!)).toEqual(["current"]);
    expect(matchesLogoutSession(session, "current", { sub: "another", sid })).toBe(false);
  });
  it("keeps an interrupted first authorization out of the browser logout recipients", async () => {
    const person = await makePerson({ status: "active", workEmail: "person@example.invalid" });
    const { sub } = await enrollPerson(person.id, await makeUser("admin"), false);
    const provider = createProvider();
    const session = new provider.Session();
    session.loginAccount({ accountId: sub });
    session.ensureClientContainer("current");
    const sid = session.sidFor("current");
    // oidc-provider looks up the grant before redirecting for consent.
    expect(session.grantIdFor("unfinished")).toBeUndefined();
    await session.save(3600);
    const restored = await provider.Session.find(session.jti);
    expect(restored?.authorizations).toEqual({ current: { sid } });
  });
  it("only redeems a code once even with two simultaneous token requests", async () => {
    const store = new Store("AuthorizationCode"),
      token = secret();
    const grantId = secret();
    await store.upsert(token, { grantId, codeChallenge: "sensitive challenge" }, 60);
    const [persisted] = await q().select().from(nativeArtifacts);
    expect(persisted?.id).not.toBe(token);
    expect(persisted?.payload).not.toContain("sensitive challenge");
    const results = await Promise.allSettled([store.consume(token), store.consume(token)]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect((await new Store("AuthorizationCode").find(token))?.consumed).toBeTypeOf("number");
    await store.revokeByGrantId(grantId);
    expect(await store.find(token)).toBeUndefined();
  });
  it("binds browser sessions to the exact client, subject, absolute age and recovery revision", async () => {
    const person = await makePerson({ status: "active", workEmail: "person@example.invalid" });
    const actor = await makeUser("admin");
    const { sub } = await enrollPerson(person.id, actor, false);
    const id = secret(),
      uid = secret(),
      sid = secret();
    const payload = {
      accountId: sub,
      uid,
      loginTs: Math.floor(Date.now() / 1000),
      authorizations: { client: { sid, grantId: secret() } },
    };
    const store = new Store("Session");
    await store.upsert(id, payload, 43200);
    expect((await store.findByUid(uid))?.accountId).toBe(sub);
    expect(await browserActive(sub, "other", sid)).toBe(false);
    expect(await browserActive(sub, "client", sid)).toBe(true);
    await store.upsert(id, { ...payload, loginTs: payload.loginTs - 43201 }, 43200);
    expect(await browserActive(sub, "client", sid)).toBe(false);
    await store.upsert(id, payload, 43200);
    await changeIdentity(sub, actor, "recover");
    expect(await browserActive(sub, "client", sid)).toBe(false);
    expect(await store.find(id)).toBeUndefined();
  });
  it("finishes a delayed subject sign-out before issuing claims for a recovered person", async () => {
    const provider = createProvider();
    let output = "";
    const io = {
      readStdin: async () => JSON.stringify({ email: "operator@example.invalid" }),
      out: (value: string) => {
        output += value;
      },
      err: () => {},
    };
    expect(await runNative(["bootstrap"], io)).toBe(0);
    const { sub, userId } = JSON.parse(output) as { sub: string; userId: number };
    const original = (await nativeAccount(sub, "iam"))!.revision;
    const client = await provider.Client.find("iam");
    const send = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const lookup = vi
      .spyOn(provider.Client, "find")
      .mockResolvedValue(Object.assign(client!, { backchannelLogout: send }));
    try {
      await watchAccess(provider, "iam", sub, original);
      expect(send).not.toHaveBeenCalled();
      expect(await runNative(["recover", "--id", String(userId)], io)).toBe(0);
      const current = (await nativeAccount(sub, "iam"))!.revision;
      expect(current).not.toBe(original);
      await expect(watchAccess(provider, "iam", sub, current)).rejects.toThrow("pending");
      const [delivery] = await q().select().from(nativeDeliveries);
      expect(delivery?.attempts).toBe(1);
      await q()
        .update(nativeDeliveries)
        .set({ nextAt: new Date(0) })
        .where(eq(nativeDeliveries.id, delivery!.id));
      await watchAccess(provider, "iam", sub, current);
      await watchAccess(provider, "iam", sub, current);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenCalledWith(sub, undefined);
      expect(await q().select().from(nativeDeliveries)).toHaveLength(0);
    } finally {
      lookup.mockRestore();
    }
  });
  it("offers ES256 first and avoids runtime-dependent algorithms for new passkeys", async () => {
    const person = await makePerson({ status: "active", workEmail: "person@example.invalid" });
    const { code } = await enrollPerson(person.id, await makeUser("admin"), false);
    const { options } = await beginEnrollment(code);
    expect(options).toMatchObject({
      pubKeyCredParams: [{ alg: -7 }, { alg: -8 }, { alg: -257 }, { alg: -35 }],
    });
  });
  it("uses fixed refusal names for unknown passkeys and incorrect user handles", async () => {
    const person = await makePerson({ status: "active", workEmail: "person@example.invalid" });
    const { sub } = await enrollPerson(person.id, await makeUser("admin"), false);
    const id = secret();
    await q().insert(nativeCredentials).values({ id, sub, data: {} });
    const attempt = async (credentialId: string, userHandle: string) => {
      const { token } = await beginAuthentication("/add");
      return authenticate("/add", token, { id: credentialId, response: { userHandle } } as never);
    };
    await expect(attempt(secret(), Buffer.from(sub).toString("base64url"))).rejects.toMatchObject({
      name: "UnknownPasskey",
    });
    await expect(attempt(id, Buffer.from(randomUUID()).toString("base64url"))).rejects.toMatchObject({
      name: "PasskeyHandleMismatch",
    });
    await expect(attempt(id, "")).rejects.toMatchObject({ name: "MissingPasskeyHandle" });
  });
  it("makes codes and registration challenges single-use and separate from sign-in", async () => {
    const person = await makePerson({ status: "active", workEmail: "person@example.invalid" });
    const { code } = await enrollPerson(person.id, await makeUser("admin"), false);
    const registration = await beginEnrollment(code);
    await expect(beginEnrollment(code)).rejects.toThrow();
    expect(registration.options).toMatchObject({
      rp: { id: "login.example.invalid" },
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    expect((await beginAuthentication("/add")).options).toMatchObject({
      rpId: "login.example.invalid",
      userVerification: "required",
    });
    await expect(register(registration.token, {} as never)).rejects.toThrow();
    await expect(register(registration.token, {} as never)).rejects.toThrow("expired");
    expect(await q().select().from(nativeArtifacts).where(eq(nativeArtifacts.model, "Session"))).toHaveLength(
      0,
    );
  });
  it("distinguishes an unavailable access check from invalid client credentials", async () => {
    const server = loginServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    const check = (client_secret: string) =>
      new Promise<number | undefined>((resolve, reject) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port: address.port,
            path: "/native/status",
            method: "POST",
            headers: { Host: "login.example.invalid", "Content-Type": "application/json" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ client_id: "iam", client_secret, sub: "person" }));
      });
    const read = vi.spyOn(directory, "nativeAccount").mockRejectedValueOnce(new Error("offline"));
    try {
      expect(await check("wrong")).toBe(403);
      expect(await check(config().OIDC_CLIENT_SECRET)).toBe(503);
      expect(await check(config().OIDC_CLIENT_SECRET)).toBe(200);
    } finally {
      read.mockRestore();
      server.close();
    }
  });
  it("does not disclose status to an unregistered caller or conflate an empty sid with a personal token", async () => {
    const input = { client_id: "iam", client_secret: config().OIDC_CLIENT_SECRET, sub: randomUUID() };
    await expect(status({ ...input, client_secret: "wrong" })).rejects.toThrow();
    await expect(status({ ...input, sid: "" })).rejects.toThrow();
    expect(await status(input)).toEqual({ active: false });
  });
});
