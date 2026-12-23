import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config, overrideConfigForTests, resetConfigForTests } from "../config";
import { SmtpAdapter } from "../adapters/smtp";
import { makeConnection } from "../test/fixtures";
import { getDb } from "../db/client";
import { auditEvents, staffRevisions, users } from "../db/schema";
import type * as BundledAuth from "../auth/bundled";
import type * as SessionModule from "../auth/session";
import type * as NativeSession from "../native/session";
import { createUser, request, resetDatabase } from "../test/helpers";

/**
 * Account settings and enrollment for bundled sign-in. Its two
 * private services are not part of these tests: a session is the user of
 * `x-test-user` (a My access session with `x-test-personal`), its passkey
 * counts as just verified, and each test says what the credential service
 * answers. tests/browser/bundled/run.mjs checks the real services.
 */

const service = vi.hoisted(() => ({ call: vi.fn() }));

vi.mock("../auth/bundled", async (importOriginal) => ({
  ...(await importOriginal<typeof BundledAuth>()),
  bundledSession: async () => true,
  bundledClaims: () => ({ auth_time: 1700000000 }),
  identityService: service.call,
}));
vi.mock("../native/session", async (importOriginal) => ({
  ...(await importOriginal<typeof NativeSession>()),
  freshNativeSession: async () => true,
}));
vi.mock("../auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof SessionModule>()),
  currentSession: async (c: Context, personal = false) => {
    const id = Number(c.req.header("x-test-user") ?? 0);
    // As the real one: staff routes never see a My access session.
    if (!id || (c.req.header("x-test-personal") && !personal)) return null;
    const [user] = await getDb().select().from(users).where(eq(users.id, id));
    return user ? { user, idToken: "header.claims.signature" } : null;
  },
}));

const COOKIE = "c".repeat(43);
const CODE = "k".repeat(43);
const cookie = { cookie: "iam_session=" + COOKIE };

const events = async (action: string) =>
  (await getDb().select().from(auditEvents).where(eq(auditEvents.action, action))).map(
    ({ actorId, targetId, details }) => ({ actorId, targetId, details }),
  );

beforeEach(async () => {
  await resetDatabase();
  resetConfigForTests();
  overrideConfigForTests({ IAM_BUNDLED: true });
  service.call.mockReset();
});

describe("account security", () => {
  afterEach(() => vi.restoreAllMocks());
  const personal = { ...cookie, "x-test-personal": "1" };
  const path = "/api/v1/me/email/";
  const status = "/api/v1/me/security";
  const member = () => createUser("viewer", "ada@example.invalid", { oidcSubject: "101" });
  const enableMail = () => makeConnection({ adapter: "smtp", secretData: "" });

  it("uses only the current account and delivers the code exclusively by email", async () => {
    const user = await member();
    await enableMail();
    const mail = vi.spyOn(SmtpAdapter.prototype, "sendMessage").mockResolvedValue();
    const code = "one-time-secret";
    const own = { user, headers: personal };
    service.call
      .mockResolvedValueOnce({ verified: false, login: user.email, verificationCode: code })
      .mockResolvedValueOnce({ verificationCode: code })
      .mockResolvedValueOnce({ verified: true });
    const details = await request("GET", status, own);
    expect(details.body).toEqual({
      email: user.email,
      login: user.email,
      verified: false,
      delivery: "available",
      remembered: false,
      authenticatedAt: new Date(1700000000000).toISOString(),
    });
    expect(details.headers.get("cache-control")).toContain("no-store");
    const sent = await request("POST", path + "send", { ...own, body: {} });
    expect(sent.body).toEqual({ sent: true });
    expect(mail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: [user.email], body: expect.stringContaining(code) }),
    );
    const verified = await request("POST", path + "verify", { ...own, body: { code } });
    expect(verified.body).toEqual({ verified: true });
    for (const [, input] of service.call.mock.calls) {
      expect(input).toMatchObject({
        email: user.email,
        subject: user.oidcSubject,
        session: expect.stringMatching(/^my-access:[a-f0-9]{64}$/),
      });
    }
    expect(service.call.mock.lastCall![1]).toMatchObject({ action: "verifyEmail", code });
    for (const action of ["bundled.email_sent", "bundled.email_verified"])
      expect(await events(action)).toEqual([{ actorId: user.id, targetId: String(user.id), details: {} }]);
    expect(JSON.stringify(await getDb().select().from(auditEvents))).not.toContain(code);
  });

  it("rejects account overrides, unavailable delivery and read-only changes before requesting a code", async () => {
    const user = await member();
    const send = (body: unknown) => request("POST", path + "send", { user, body, headers: cookie });
    expect((await request("GET", status, { headers: cookie })).status).toBe(401);
    expect((await send({ email: "other@example.invalid" })).status).toBe(422);
    expect((await send({})).status).toBe(409);
    await enableMail();
    overrideConfigForTests({ READ_ONLY: true });
    expect((await send({})).status).toBe(409);
    expect(
      (await request("POST", path + "verify", { user, body: { code: "123" }, headers: cookie })).status,
    ).toBe(409);
    overrideConfigForTests({ IAM_BUNDLED: false });
    expect((await request("GET", status, { user, headers: cookie })).status).toBe(404);
    expect(service.call).not.toHaveBeenCalled();
  });

  it("reports failed delivery, invalid codes and stale sessions without exposing the code", async () => {
    const user = await member();
    await enableMail();
    const code = "private-code";
    vi.spyOn(SmtpAdapter.prototype, "sendMessage").mockRejectedValue(new Error(code));
    service.call
      .mockResolvedValueOnce({ verificationCode: code })
      .mockResolvedValueOnce({ denied: "code" })
      .mockResolvedValueOnce({ denied: "passkey" })
      .mockRejectedValueOnce(new Error(code));
    const verify = () => request("POST", path + "verify", { user, headers: cookie, body: { code } });
    const send = await request("POST", path + "send", { user, headers: cookie, body: {} });
    expect(send.body.error.code).toBe("mail_failed");
    expect((await verify()).body.error.code).toBe("invalid_code");
    expect((await verify()).body.error.code).toBe("native_reauth");
    const failed = await verify();
    expect(failed.status).toBe(503);
    expect(await events("bundled.email_verified")).toEqual([]);
    expect(await events("bundled.email_sent")).toEqual([]);
    expect(JSON.stringify([send.body, failed.body, await getDb().select().from(auditEvents)])).not.toContain(
      code,
    );
  });

  it("limits sends and guesses by user across staff and personal sessions", async () => {
    const user = await member();
    await enableMail();
    service.call.mockResolvedValue({ denied: "code" });
    for (const [action, count, body] of [
      ["send", 3, {}],
      ["verify", 8, { code: "guess" }],
    ] as const) {
      for (let i = 0; i < count; i++) await request("POST", path + action, { user, headers: cookie, body });
      const refused = await request("POST", path + action, { user, headers: personal, body });
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    }
    expect(service.call).toHaveBeenCalledTimes(11);
  });

  it("only lets the signed-in user opt in to remembering their own account", async () => {
    const user = await member();
    const remember = (body: unknown) =>
      request("POST", "/api/v1/me/browser", { headers: personal, user, body });
    expect((await remember({ remember: true, subject: "102" })).status).toBe(422);
    const saved = await remember({ remember: true });
    expect(saved.headers.get("set-cookie")).toMatch(/iam_account=.*HttpOnly/);
    expect(saved.headers.get("set-cookie")).not.toContain(user.email);
    expect((await remember({ remember: false })).headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await events("bundled.browser_preference")).toHaveLength(2);
  });
});

describe("a spare passkey", () => {
  const add = (user: { id: number }, headers: Record<string, string> = {}) =>
    request("POST", "/api/v1/me/passkeys", { user, body: {}, headers: { ...cookie, ...headers } });

  it("gives the credential service the session, as a proof for a My access session", async () => {
    const staff = await createUser("viewer", "ada@example.invalid", { oidcSubject: "101" });
    service.call.mockResolvedValue({ code: CODE });
    expect((await add(staff)).body).toEqual({ code: CODE });
    expect(service.call).toHaveBeenLastCalledWith("/control/actions", {
      action: "add",
      session: COOKIE,
      subject: "101",
    });
    expect((await add(staff, { "x-test-personal": "1" })).status).toBe(200);
    // Never the cookie itself: it would count as a staff session.
    expect(service.call.mock.lastCall![1].session).toMatch(/^my-access:[a-f0-9]{64}$/);
    expect(await events("bundled.add_passkey")).toHaveLength(2);
  });

  it("lets one account ask for all ten in a row, but not flood the credential service", async () => {
    const one = await createUser("viewer", "ada@example.invalid", { oidcSubject: "101" });
    const other = await createUser("viewer", "ben@example.invalid", { oidcSubject: "102" });
    service.call.mockResolvedValue({ code: CODE });
    for (let n = 0; n < 20; n++) expect((await add(one)).status).toBe(200);
    // A second session of the same account does not get a count of its own.
    const rejected = await add(one, { "x-test-personal": "1" });
    expect(rejected.status).toBe(429);
    expect(Number(rejected.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(service.call).toHaveBeenCalledTimes(20);
    expect((await add(other)).status).toBe(200);
  });

  it("says that setup is unavailable, and leaves a trace, when no usable answer comes", async () => {
    const user = await createUser("viewer", "ada@example.invalid", { oidcSubject: "101" });
    for (const answer of [{ denied: "service" }, { code: "short" }, {}, null]) {
      service.call.mockResolvedValueOnce(answer);
      const { status, body } = await add(user);
      expect([status, body.error.code]).toEqual([503, "identity_unavailable"]);
    }
    service.call.mockRejectedValueOnce(new Error("Identity service refused request"));
    expect((await add(user)).status).toBe(503);
    service.call.mockResolvedValueOnce({ denied: "limit" });
    expect((await add(user)).body.error.code).toBe("passkey_limit");
    service.call.mockResolvedValueOnce({ denied: "passkey" });
    expect((await add(user)).body.error.code).toBe("native_reauth");
    expect(await events("bundled.add_passkey_failed")).toHaveLength(7);
    expect(await events("bundled.add_passkey")).toHaveLength(0);
  });

  it("needs a session", async () => {
    expect((await request("POST", "/api/v1/me/passkeys", { body: {}, headers: cookie })).status).toBe(401);
    expect(service.call).not.toHaveBeenCalled();
  });
});

describe("personal passkey management", () => {
  const key = "d".repeat(64);
  const path = "/api/v1/me/passkeys";
  const headers = { ...cookie, "x-test-personal": "1" };
  it("uses the signed-in member for every action and never audits labels or assertions", async () => {
    const user = await createUser("viewer", "ada@example.invalid", { oidcSubject: "101" });
    const item = {
      key,
      label: "Laptop",
      createdAt: null,
      lastUsedAt: "2026-01-02T03:04:05Z",
      canRemove: true,
    };
    service.call.mockResolvedValueOnce({ keys: [{ ...item, credential: "private" }] });
    expect((await request("GET", path, { user, headers })).body).toEqual([item]);
    const change = (body: unknown) => request("POST", path + "/manage", { user, headers, body });
    expect((await change({ action: "rename", key, label: "Laptop", subject: "202" })).status).toBe(422);
    expect((await change({ action: "rename", key, label: "  " })).status).toBe(422);
    expect((await change({ action: "testChallenge", subject: "202" })).status).toBe(422);
    expect((await change({ action: "test", key, assertion: {} })).status).toBe(422);
    expect(service.call).toHaveBeenCalledTimes(1);
    service.call
      .mockResolvedValueOnce({ saved: true })
      .mockResolvedValueOnce({ options: { challenge: "test" } })
      .mockResolvedValueOnce({ matched: key, credential: "private" })
      .mockResolvedValueOnce({ options: { challenge: "once" } })
      .mockResolvedValueOnce({ saved: true });
    expect((await change({ action: "rename", key, label: "Laptop" })).status).toBe(200);
    expect((await change({ action: "testChallenge" })).body).toEqual({ challenge: "test" });
    expect((await change({ action: "test", assertion: { signature: "private" } })).body).toEqual({ key });
    expect((await change({ action: "challenge", key })).body).toEqual({ challenge: "once" });
    expect((await change({ action: "remove", key, assertion: { signature: "private" } })).status).toBe(200);
    for (const [, input] of service.call.mock.calls) {
      expect(input.session).toMatch(/^my-access:[a-f0-9]{64}$/);
      expect(input.subject).toBe("101");
    }
    for (const action of ["bundled.passkey_renamed", "bundled.passkey_removed", "bundled.passkey_tested"])
      expect(await events(action)).toEqual([{ actorId: user.id, targetId: String(user.id), details: {} }]);
  });
  it("records an uncertain removal without claiming it succeeded", async () => {
    const user = await createUser("viewer", "ada@example.invalid", { oidcSubject: "101" });
    service.call.mockRejectedValue(new Error("lost reply"));
    const response = await request("POST", path + "/manage", {
      user,
      headers: cookie,
      body: { action: "remove", key, assertion: {} },
    });
    expect(response.status).toBe(503);
    expect(await events("bundled.remove_passkey_failed")).toHaveLength(1);
    expect(await events("bundled.passkey_removed")).toEqual([]);
  });
});

describe("a first or recovery code from a superadmin", () => {
  const recover = (actor: { id: number }, target: { id: number }) =>
    request("POST", "/api/v1/admin/bundled/" + target.id, {
      user: actor,
      body: { action: "recover" },
      headers: cookie,
    });
  const people = async () => ({
    actor: await createUser("superadmin", "ada@example.invalid", { oidcSubject: "101" }),
    target: await createUser("viewer", "ben@example.invalid", { oidcSubject: "102", isActive: false }),
  });
  const policy = () => ({
    issuer: config().oidcIssuerConfigured,
    clientId: config().OIDC_CLIENT_ID,
    mode: "local" as const,
    maxAgeSeconds: 600,
    directory: null,
    bundled: config().APP_URL,
  });

  // A recovery removes the old passkeys at the provider before it answers.
  it("leaves a trace when the answer of the credential service is lost", async () => {
    const { actor, target } = await people();
    service.call.mockRejectedValue(new Error("timeout"));
    expect((await recover(actor, target)).body.error.code).toBe("identity_unavailable");
    expect(await events("bundled.recover_failed")).toEqual([
      { actorId: actor.id, targetId: String(target.id), details: { reason: "unavailable" } },
    ]);
    expect(await events("bundled.recover")).toEqual([]);
  });

  it("leaves a trace when the credential service refuses", async () => {
    const { actor, target } = await people();
    service.call.mockResolvedValue({ denied: "target" });
    expect((await recover(actor, target)).status).toBe(409);
    expect(await events("bundled.recover_failed")).toEqual([
      { actorId: actor.id, targetId: String(target.id), details: { reason: "target" } },
    ]);
  });

  it("leaves a trace when the account changed while the code was issued", async () => {
    const { actor, target } = await people();
    // No bundled staff mapping is active any more.
    service.call.mockResolvedValue({ code: CODE });
    expect((await recover(actor, target)).status).toBe(409);
    expect(await events("bundled.recover_failed")).toEqual([
      { actorId: actor.id, targetId: String(target.id), details: { reason: "changed" } },
    ]);
    expect(await events("bundled.recover")).toEqual([]);
  });

  it("records the code it hands out", async () => {
    const { actor, target } = await people();
    await getDb().insert(staffRevisions).values({ policy: policy(), links: [] });
    service.call.mockResolvedValue({ code: CODE });
    expect((await recover(actor, target)).body).toEqual({ code: CODE, confirmed: false });
    expect(service.call).toHaveBeenCalledWith("/control/actions", {
      action: "recover",
      session: COOKIE,
      userId: target.id,
      subject: "102",
    });
    expect(await events("bundled.recover")).toHaveLength(1);
    expect(await events("bundled.recover_failed")).toEqual([]);
  });
});
