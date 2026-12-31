import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { config, overrideConfigForTests, resetConfigForTests } from "../config";
import { q } from "../db/tx";
import { auditEvents, nativeArtifacts, nativeCredentials, nativeDeliveries, people } from "../db/schema";
import { makePerson, makeTeam, makeUser, useEngineFixtures } from "../test/fixtures";
import { authenticate, beginAuthentication, beginEnrollment, creationOptions, register } from "./passkeys";
import { createProvider, matchesLogoutSession } from "./provider";
import { seal, open } from "./crypto";
import { acceptedAlgorithm, SIGNING_ALGORITHMS } from "../core/signing";
import { changeIdentity, enrollPerson } from "./enrollment";
import { browserActive, revisions, Store } from "./store";
import { accountSettings, beginChange, finishChange, saveChange } from "./account";
import { saveClient } from "./clients";
import { loginServer, status } from "./login";
import { once } from "node:events";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify, type JSONWebKeySet } from "jose";
import * as directory from "./directory";
import * as passkeys from "./passkeys";
import { watchAccess } from "./notifications";
import { digest, nativeAccount } from "./directory";
import { runNative } from "../cli/native";

const secret = () => randomBytes(32).toString("base64url");
const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" });
const keys = Buffer.from(JSON.stringify([{ ...privateKey, kid: "test", alg: "RS256", use: "sig" }])).toString(
  "base64url",
);

const ISSUER = "https://login.example.invalid";

/** A browser as the login service sees one: it keeps the cookies it is sent and follows no redirect. */
function browser(port: number) {
  const jar = new Map<string, string>();
  const send = (method: string, path: string, data?: unknown) =>
    new Promise<{ status: number; location: string; body: string }>((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port,
          path,
          method,
          headers: {
            Host: "login.example.invalid",
            ...(jar.size ? { Cookie: [...jar].map(([name, value]) => name + "=" + value).join("; ") } : {}),
            ...(data === undefined ? {} : { "Content-Type": "application/json", Origin: ISSUER }),
          },
        },
        (res) => {
          for (const line of res.headers["set-cookie"] ?? []) {
            const pair = line.split(";")[0]!;
            const name = pair.slice(0, pair.indexOf("="));
            const value = pair.slice(pair.indexOf("=") + 1);
            if (value) jar.set(name, value);
            else jar.delete(name);
          }
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (part: string) => (body += part));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, location: String(res.headers.location ?? ""), body }),
          );
        },
      );
      req.on("error", reject);
      req.end(data === undefined ? undefined : JSON.stringify(data));
    });
  /** Where a redirect leads: a path of the login service, or the address of another site. */
  const follow = async (path: string, hops = 6): Promise<string> => {
    for (let hop = 0; hop < hops && path.startsWith("/"); hop += 1) {
      const { status, location } = await send("GET", path);
      if (status !== 302 && status !== 303) return path;
      const url = new URL(location, ISSUER);
      path = url.origin === ISSUER ? url.pathname + url.search : url.href;
    }
    return path;
  };
  return {
    jar,
    follow,
    get: (path: string) => send("GET", path),
    post: (path: string, data: unknown) => send("POST", path, data),
  };
}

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
  it("uses the chosen name only for profile claims and leaves managed people and access alone", async () => {
    const actor = await makeUser("superadmin");
    const team = await makeTeam([]);
    const person = await makePerson({ status: "active", teamId: team.id });
    const { sub } = await enrollPerson(person.id, actor, false);
    const client = {
      name: "Test",
      redirectUri: "https://app.example.invalid/callback",
      logoutUri: "https://app.example.invalid/logout",
      backchannelUri: null,
      rules: [{ source: "team" as const, id: team.id, groups: [] }],
    };
    const profile = await saveClient(actor, { ...client, scopes: ["openid", "profile"] });
    const minimal = await saveClient(actor, { ...client, scopes: ["openid"] });
    expect(await nativeAccount(sub, "iam")).toBeNull();
    const before = await nativeAccount(sub, profile.id);
    const id = secret();
    await q().insert(nativeCredentials).values({ id, sub, data: {} });
    const provider = createProvider();
    const session = new provider.Session();
    session.loginAccount({ accountId: sub });
    await session.save(3600);
    const settings = await revisions.run(new Map(), async () =>
      accountSettings((await provider.Session.find(session.jti))!),
    );
    expect(settings?.account.name).toBe("Ada Lovelace");
    await saveChange(settings!.account, { action: "name", name: "A. Example" }, id);
    expect(await nativeAccount(sub, profile.id)).toEqual({ ...before, name: "A. Example" });
    expect(await nativeAccount(sub, minimal.id)).toMatchObject({ name: "", email: "" });
    expect(await nativeAccount(sub, "iam")).toBeNull();
    expect(await q().select().from(people)).toEqual([person]);
    const audit = await q().select().from(auditEvents).where(eq(auditEvents.action, "native.name_changed"));
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain("A. Example");
    await changeIdentity(sub, actor, "recover");
    expect(await provider.Session.find(session.jti)).toBeUndefined();
    await expect(saveChange(settings!.account, { action: "name", name: "Stale" }, id)).rejects.toThrow(
      "changed",
    );
  });
  it("binds changes to the signed-in session, subject and exact operation", async () => {
    const actor = await makeUser("admin");
    const person = await makePerson({ status: "active" });
    const { sub } = await enrollPerson(person.id, actor, false);
    const id = secret(),
      other = secret(),
      binding = secret();
    await q()
      .insert(nativeCredentials)
      .values([
        { id, sub, data: {} },
        { id: other, sub: randomUUID(), data: {} },
      ]);
    const settings = {
      account: (await nativeAccount(sub))!,
      binding,
      keys: [{ id, label: null, lastUsedAt: null, createdAt: new Date() }],
    };
    const input = { binding, change: { action: "name", name: "Test" } };
    for (const change of [
      { action: "name", name: " " },
      { action: "name", name: "A\nB" },
      { action: "name", name: "a".repeat(201) },
      { ...input.change, role: "admin" },
      { action: "remove", key: digest(id) },
    ])
      await expect(beginChange(settings, { binding, change })).rejects.toThrow();
    await expect(beginChange(settings, { ...input, binding: secret() })).rejects.toThrow();
    const { token, options } = await beginChange(settings, input);
    expect(options).toMatchObject({ allowCredentials: [{ id }], userVerification: "required" });
    const credential = {
      id: other,
      rawId: other,
      type: "public-key",
      clientExtensionResults: {},
      response: { clientDataJSON: secret(), authenticatorData: secret(), signature: secret() },
    };
    await expect(finishChange(settings, token, { ...input, credential })).rejects.toMatchObject({
      name: "PasskeyHandleMismatch",
    });
    const challenge = await beginChange(settings, input);
    await expect(
      finishChange(settings, challenge.token, { binding, change: { action: "add" }, credential }),
    ).rejects.toThrow("another request");
    await expect(finishChange(settings, challenge.token, { ...input, credential })).rejects.toThrow(
      "expired",
    );
  });
  it("removes only a different key on the same account and preserves a working key under concurrent removals", async () => {
    const person = await makePerson({ status: "active" });
    const { sub } = await enrollPerson(person.id, await makeUser("admin"), false);
    const owner = (await nativeAccount(sub))!;
    const a = secret(),
      b = secret(),
      foreign = secret();
    await q()
      .insert(nativeCredentials)
      .values([
        { id: a, sub, data: {} },
        { id: b, sub, data: {} },
        { id: foreign, sub: randomUUID(), data: {} },
      ]);
    const remove = (target: string, verified: string) =>
      saveChange(owner, { action: "remove", key: digest(target) }, verified);
    await expect(remove(a, a)).rejects.toThrow();
    await expect(remove(foreign, a)).rejects.toThrow();
    await expect(remove(a, foreign)).rejects.toThrow();
    await expect(
      saveChange(owner, { action: "rename", key: digest(foreign), label: "Other" }, a),
    ).rejects.toThrow();
    const results = await Promise.allSettled([remove(a, b), remove(b, a)]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const keys = await q().select().from(nativeCredentials).where(eq(nativeCredentials.sub, sub));
    expect(keys).toHaveLength(1);
    const remaining = keys[0]!.id;
    await expect(remove(remaining, remaining)).rejects.toThrow();
    await expect(creationOptions(owner, remaining === a ? b : a)).rejects.toThrow("removed");
    const audit = await q()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "native.passkey_removed"));
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(remaining);
  });

  it("survives a restart without publishing a private signing key or allowing an unknown client", async () => {
    const metadata = await createProvider().Client.find("iam");
    expect(metadata?.redirectUris).toEqual(["https://iam.example.invalid/oidc/callback/"]);
    expect(metadata?.grantTypes).toEqual(["authorization_code"]);
    expect(await createProvider().Client.find("unregistered")).toBeUndefined();
    const ciphertext = seal("Session:one", { credential: "private" });
    expect(() => open("Session:two", ciphertext)).toThrow();
    expect(open("Session:one", ciphertext)).toEqual({ credential: "private" });
  });
  it.each([
    ["ES256", "ec", { namedCurve: "P-256" }],
    ["EdDSA", "ed25519", {}],
    ["PS256", "rsa", { modulusLength: 2048 }],
  ] as const)(
    "signs with the first key's algorithm (%s) and still publishes the previous key",
    async (alg, type, options) => {
      const jwk = generateKeyPairSync(type as "rsa", options as { modulusLength: number }).privateKey.export({
        format: "jwk",
      });
      const previous = JSON.parse(Buffer.from(keys, "base64url").toString()) as object[];
      const all = [{ ...jwk, kid: "next", alg, use: "sig" }, ...previous];
      overrideConfigForTests({ NATIVE_SIGNING_KEYS: Buffer.from(JSON.stringify(all)).toString("base64url") });
      const provider = createProvider();
      const client = (await provider.Client.find("iam"))!;
      const token = new provider.IdToken({ sub: "subject" }, { client, ctx: undefined as never });
      const signed = await token.issue({ use: "idtoken" });
      expect(decodeProtectedHeader(signed)).toMatchObject({ alg, kid: "next" });
      expect(acceptedAlgorithm(signed)).toBe(true);
      const server = createServer(provider.callback()).listen(0, "127.0.0.1");
      try {
        await once(server, "listening");
        const { port } = server.address() as AddressInfo;
        const published = await fetch(`http://127.0.0.1:${port}/jwks`).then(
          (r) => r.json() as Promise<JSONWebKeySet>,
        );
        expect(published.keys.map(({ kid }) => kid)).toEqual(["next", "test"]);
        expect(JSON.stringify(published)).not.toContain('"d":');
        const { payload } = await jwtVerify(signed, createLocalJWKSet(published), {
          algorithms: SIGNING_ALGORITHMS,
        });
        expect(payload.aud).toBe("iam");
      } finally {
        server.close();
      }
    },
  );
  it("refuses a signing key for an algorithm the apps do not accept", () => {
    const jwk = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" });
    const all = [{ ...jwk, kid: "next", alg: "RS384", use: "sig" }];
    overrideConfigForTests({ NATIVE_SIGNING_KEYS: Buffer.from(JSON.stringify(all)).toString("base64url") });
    expect(() => createProvider()).toThrow("must contain a private signing key");
  });
  it("refuses a damaged signing key without showing it", () => {
    const make = (type: "ec" | "ed25519" | "rsa", options: object, alg: string) => ({
      ...generateKeyPairSync(type as "rsa", options as { modulusLength: number }).privateKey.export({
        format: "jwk",
      }),
      alg,
      use: "sig",
      kid: "next",
    });
    const ec = make("ec", { namedCurve: "P-256" }, "ES256");
    const ed = make("ed25519", {}, "EdDSA");
    const rsa = make("rsa", { modulusLength: 2048 }, "RS256");
    const damaged = [
      ...[{ x: "" }, { y: "" }, { d: "AA" }, { x: ec.y, y: ec.x }].map((change) => ({ ...ec, ...change })),
      { ...ed, x: "" },
      { ...rsa, e: "" },
      { ...rsa, qi: "" },
      { ...rsa, p: undefined },
    ];
    for (const key of damaged) {
      overrideConfigForTests({
        NATIVE_SIGNING_KEYS: Buffer.from(JSON.stringify([key])).toString("base64url"),
      });
      let error: Error | undefined;
      try {
        createProvider();
      } catch (thrown) {
        error = thrown as Error;
      }
      expect(error).toBeInstanceOf(Error);
      expect(error!.cause).toBeUndefined();
      expect(error!.message).not.toContain(key.d);
    }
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
  it("lets only the browser that started a sign-in use it and finish it", async () => {
    const actor = await makeUser("superadmin");
    const team = await makeTeam([]);
    const person = await makePerson({ status: "active", teamId: team.id });
    const { sub } = await enrollPerson(person.id, actor, false);
    const client = await saveClient(actor, {
      name: "Test",
      redirectUri: "https://app.example.invalid/callback",
      logoutUri: "https://app.example.invalid/logout",
      backchannelUri: null,
      rules: [{ source: "team" as const, id: team.id, groups: [] }],
      scopes: ["openid"],
    });
    const authorize =
      "/auth?" +
      new URLSearchParams({
        client_id: client.id,
        response_type: "code",
        redirect_uri: "https://app.example.invalid/callback",
        scope: "openid",
        state: "state",
        code_challenge: createHash("sha256").update(secret()).digest("base64url"),
        code_challenge_method: "S256",
      }).toString();
    // The passkey itself is checked elsewhere: here everyone who tries is this person.
    const verified = vi
      .spyOn(passkeys, "authenticate")
      .mockImplementation(async () => (await nativeAccount(sub))!);
    const server = loginServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    const signIn = async (who: ReturnType<typeof browser>, page: string) => {
      const options = await who.post(page + "/options", {});
      const done = await who.post(page + "/verify", { id: "key", response: {} });
      return { statuses: [options.status, done.status], body: done.body };
    };
    const signedIn = /^https:\/\/app\.example\.invalid\/callback\?code=/;
    try {
      // The browser that started the sign-in finishes it: sign-in, consent, back to the app.
      const owner = browser(address.port);
      const page = await owner.follow(authorize);
      expect(page).toMatch(/^\/interaction\/[\w-]+$/);
      expect((await owner.get(page)).status).toBe(200);
      const done = await signIn(owner, page);
      expect(done.statuses).toEqual([200, 200]);
      const resume = new URL((JSON.parse(done.body) as { url: string }).url);
      expect(await owner.follow(resume.pathname)).toMatch(signedIn);

      // A different registered app can use the existing login on its first visit.
      const second = await saveClient(actor, {
        name: "Second",
        redirectUri: "https://second.example.invalid/callback",
        logoutUri: "https://second.example.invalid/logout",
        backchannelUri: null,
        rules: [{ source: "team", id: team.id, groups: [] }],
        scopes: ["openid"],
      });
      const silent = new URL(authorize, ISSUER);
      silent.searchParams.set("client_id", second.id);
      silent.searchParams.set("redirect_uri", "https://second.example.invalid/callback");
      silent.searchParams.set("prompt", "none");
      const check = silent.pathname + silent.search;
      expect(await browser(address.port).follow(check)).toContain("error=login_required");
      expect(await owner.follow(check)).toMatch(/^https:\/\/second\.example\.invalid\/callback\?code=/);

      // A site on a sibling subdomain can set cookies for the parent domain. It
      // starts a sign-in itself and plants that sign-in's cookie in someone's browser.
      const attacker = browser(address.port);
      const planted = await attacker.follow(authorize);
      const victim = browser(address.port);
      for (const name of ["mg_interaction", "mg_interaction.sig"])
        victim.jar.set(name, attacker.jar.get(name)!);
      const shown = (await victim.get(planted)).status;
      const tried = await signIn(victim, planted);
      // What the attacker's own browser then gets: never the victim's sign-in.
      expect(await attacker.follow(planted.replace("/interaction/", "/auth/"))).not.toMatch(signedIn);
      expect([shown, ...tried.statuses]).toEqual([403, 403, 403]);

      // The other way round: a finished sign-in, planted to sign a browser in as someone else.
      const other = browser(address.port);
      const theirs = await other.follow(authorize);
      expect((await signIn(other, theirs)).statuses).toEqual([200, 200]);
      const target = browser(address.port);
      for (const name of ["mg_resume", "mg_resume.sig"]) target.jar.set(name, other.jar.get(name)!);
      const resumed = await target.get(theirs.replace("/interaction/", "/auth/"));
      expect(resumed.status).toBe(403);
      expect([...target.jar.keys()].filter((name) => name.includes("mg_session"))).toEqual([]);
      // Its own browser still can.
      expect(await other.follow(theirs.replace("/interaction/", "/auth/"))).toMatch(signedIn);

      // A page that keeps starting sign-ins in one browser does not fill it with cookies.
      const flooded = browser(address.port);
      const pages: string[] = [];
      for (let count = 0; count < 23; count += 1) pages.push(await flooded.follow(authorize));
      expect([...flooded.jar.keys()].filter((name) => name.includes("mg_flow.")).length).toBe(20);
      expect([(await flooded.get(pages[0]!)).status, (await flooded.get(pages[22]!)).status]).toEqual([
        403, 200,
      ]);
    } finally {
      verified.mockRestore();
      server.close();
    }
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
