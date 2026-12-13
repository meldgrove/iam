import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { config, overrideConfigForTests, resetConfigForTests } from "../config";
import { q } from "../db/tx";
import { nativeArtifacts, nativeDeliveries } from "../db/schema";
import { makePerson, makeUser, useEngineFixtures } from "../test/fixtures";
import { beginAuthentication, beginEnrollment, register } from "./passkeys";
import { createProvider } from "./provider";
import { seal, open } from "./crypto";
import { changeIdentity, enrollPerson } from "./enrollment";
import { browserActive, Store } from "./store";
import { status } from "./login";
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
  it("does not disclose status to an unregistered caller or conflate an empty sid with a personal token", async () => {
    const input = { client_id: "iam", client_secret: config().OIDC_CLIENT_SECRET, sub: randomUUID() };
    await expect(status({ ...input, client_secret: "wrong" })).rejects.toThrow();
    await expect(status({ ...input, sid: "" })).rejects.toThrow();
    expect(await status(input)).toEqual({ active: false });
  });
});
