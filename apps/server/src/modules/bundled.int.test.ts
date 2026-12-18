import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { config, overrideConfigForTests, resetConfigForTests } from "../config";
import { getDb } from "../db/client";
import { auditEvents, staffRevisions, users } from "../db/schema";
import type * as BundledAuth from "../auth/bundled";
import type * as SessionModule from "../auth/session";
import type * as NativeSession from "../native/session";
import { createUser, request, resetDatabase } from "../test/helpers";

/**
 * The routes of the bundled sign-in that hand out passkey codes. Its two
 * private services are not part of these tests: a session is the user of
 * `x-test-user` (a My access session with `x-test-personal`), its passkey
 * counts as just verified, and each test says what the credential service
 * answers. tests/browser/bundled/run.mjs checks the real services.
 */

const service = vi.hoisted(() => ({ call: vi.fn() }));

vi.mock("../auth/bundled", async (importOriginal) => ({
  ...(await importOriginal<typeof BundledAuth>()),
  bundledSession: async () => true,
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
    const item = { key, label: "Laptop", createdAt: null, canRemove: true };
    service.call.mockResolvedValueOnce({ keys: [{ ...item, credential: "private" }] });
    expect((await request("GET", path, { user, headers })).body).toEqual([item]);
    const change = (body: unknown) => request("POST", path + "/manage", { user, headers, body });
    expect((await change({ action: "rename", key, label: "Laptop", subject: "202" })).status).toBe(422);
    expect((await change({ action: "rename", key, label: "  " })).status).toBe(422);
    expect(service.call).toHaveBeenCalledTimes(1);
    service.call
      .mockResolvedValueOnce({ saved: true })
      .mockResolvedValueOnce({ options: { challenge: "once" } })
      .mockResolvedValueOnce({ saved: true });
    expect((await change({ action: "rename", key, label: "Laptop" })).status).toBe(200);
    expect((await change({ action: "challenge", key })).body).toEqual({ challenge: "once" });
    expect((await change({ action: "remove", key, assertion: { signature: "private" } })).status).toBe(200);
    for (const [, input] of service.call.mock.calls) {
      expect(input.session).toMatch(/^my-access:[a-f0-9]{64}$/);
      expect(input.subject).toBe("101");
    }
    for (const action of ["bundled.passkey_renamed", "bundled.passkey_removed"])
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
