import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Enrollment } from "@iam/shared/api/native";
import { runNative } from "../cli/native";
import { config, overrideConfigForTests, resetConfigForTests } from "../config";
import { q } from "../db/tx";
import {
  accessProfiles,
  auditEvents,
  nativeClients,
  nativeCredentials,
  nativeIdentities,
  people,
  personTeams,
  sessions,
  users,
  type User,
} from "../db/schema";
import { startWorkflow } from "../engine/lifecycle";
import { createApp } from "../http/app";
import { makePerson, makeTeam, makeUser, useEngineFixtures } from "../test/fixtures";
import { request, signInWithTestHeader } from "../test/helpers";
import { nativeAccount, nativeClient, consumeEnrollment } from "./directory";
import * as session from "./session";

const base = "/api/v1/admin/native";
const verify = { verified: true };
const post = (user: Pick<User, "id">, path: string, body: unknown = verify) =>
  request("POST", base + path, { user, body });
const list = (user: Pick<User, "id">) => request("GET", base, { user });
async function cli(args: string[] = ["bootstrap"]) {
  let out = "",
    error = "";
  const result = await runNative(args, {
    readStdin: async () => JSON.stringify({ email: "operator@example.invalid" }),
    out: (value) => {
      out += value;
    },
    err: (value) => {
      error += value;
    },
  });
  return { result, out, error };
}
async function bootstrap() {
  const { result, out } = await cli();
  expect(result).toBe(0);
  return JSON.parse(out) as Enrollment & { userId: number };
}
const clientInput = (id: number) => ({
  name: "Test client",
  redirectUri: "https://app.example.invalid/callback",
  logoutUri: "https://app.example.invalid/login",
  backchannelUri: "https://app.example.invalid/logout",
  scopes: ["openid", "profile", "email", "groups"],
  rules: [{ source: "team", id, groups: ["Engineering"] }],
});

describe("native sign-in administration", () => {
  useEngineFixtures();
  let restore: () => void;
  beforeEach(() => {
    restore = signInWithTestHeader();
    overrideConfigForTests({
      IAM_NATIVE: true,
      oidcIssuer: "https://login.example.invalid",
      oidcIssuerConfigured: "https://login.example.invalid",
      OIDC_CLIENT_ID: "iam",
      oidcEnabled: true,
    });
    vi.spyOn(session, "freshNativeSession").mockResolvedValue(true);
  });
  afterEach(() => {
    restore();
    vi.restoreAllMocks();
    resetConfigForTests();
  });

  it("is unavailable under external sign-in, and requires fresh admin credentials", async () => {
    const user = await makeUser("admin");
    expect((await list(await makeUser("approver"))).status).toBe(403);
    expect((await request("GET", base)).status).toBe(401);
    vi.mocked(session.freshNativeSession).mockResolvedValue(false);
    expect((await post(user, "/people/1/enroll")).body.error.code).toBe("native_reauth");
    overrideConfigForTests({ IAM_NATIVE: false });
    expect((await list(user)).status).toBe(404);
    expect((await cli()).result).toBe(1);
  });

  it("offers no custom passkey bootstrap on a new production installation", async () => {
    overrideConfigForTests({ NODE_ENV: "production" });
    const result = await cli();
    expect(result.result).toBe(1);
    expect(result.error).toContain("ZITADEL");
  });

  it("requires a fresh passkey before changing app-switcher trust", async () => {
    overrideConfigForTests({
      APP_URL: "https://iam.example.invalid",
      HUB_ORIGIN: "https://hub.example.invalid",
    });
    const { userId } = await bootstrap();
    const change = (action: string) =>
      request("POST", "/api/v1/switcher", {
        user: { id: userId },
        headers: { origin: config().APP_URL },
        body: { action },
      });
    vi.mocked(session.freshNativeSession).mockResolvedValue(false);
    const stale = await change("offer");
    expect(stale.status).toBe(403);
    expect(stale.body.error.code).toBe("native_reauth");
    expect(await q().select().from(auditEvents).where(eq(auditEvents.action, "switcher.offer"))).toHaveLength(
      0,
    );
    vi.mocked(session.freshNativeSession).mockResolvedValue(true);
    expect((await change("offer")).status).toBe(200);
    expect((await change("disconnect")).status).toBe(200);
  });

  it("requires a fresh passkey for every change that is not a listed exception", async () => {
    const user = await makeUser("superadmin");
    vi.mocked(session.freshNativeSession).mockResolvedValue(false);
    const changes = new Set(
      createApp()
        .routes.filter(({ method, path }) => !["GET", "ALL"].includes(method) && path.startsWith("/api/v1/"))
        .map(({ method, path }) => `${method} ${path.slice("/api/v1".length)}`),
    );
    const unchecked: string[] = [];
    for (const change of changes) {
      const [method, path] = change.split(" ") as [string, string];
      const answer = await request(method, "/api/v1" + path.replace(/:\w+/g, "1"), { user, body: {} });
      if (answer.body?.error?.code !== "native_reauth") unchecked.push(change);
    }
    expect(changes.size).toBeGreaterThan(50);
    expect(unchecked.sort()).toEqual([
      "POST /auth/dev-login",
      "POST /auth/forget-account",
      "POST /auth/logout",
      // Other apps, with a token of their own instead of a session.
      "POST /bundled/:kind",
      "POST /hooks/switcher",
      "POST /me/browser",
      "POST /me/email/send",
      "POST /me/email/verify",
      "POST /me/passkeys",
      "POST /me/passkeys/manage",
      "POST /my-access",
      "POST /tasks/:id/cancel",
      "POST /tasks/:id/complete",
    ]);
  });

  it("requires a fresh passkey to decide about jobs and workflows, not to close a task", async () => {
    const user = await makeUser("admin");
    const change = (path: string) => request("POST", `/api/v1${path}`, { user, body: {} });
    const decisions = ["/jobs/1/approve", "/jobs/1/reject", "/jobs/1/retry", "/workflows/1/cancel"];
    vi.mocked(session.freshNativeSession).mockResolvedValue(false);
    for (const path of decisions) expect((await change(path)).body.error.code, path).toBe("native_reauth");
    expect((await change("/tasks/1/complete")).status).toBe(404);
    vi.mocked(session.freshNativeSession).mockResolvedValue(true);
    for (const path of decisions) expect((await change(path)).status, path).toBe(404);
  });

  it("bootstraps once, limits the subject to IAM and targets privileged recovery by user ID", async () => {
    const issued = await bootstrap();
    expect((await cli()).result).toBe(1);
    expect(await nativeAccount(issued.sub, "iam")).toMatchObject({ email: "operator@example.invalid" });
    expect(await nativeAccount(issued.sub, "other")).toBeNull();
    expect((await cli(["recover", "--id", "999"])).result).toBe(1);
    const fresh = await cli(["recover", "--id", String(issued.userId)]);
    expect(fresh.result).toBe(0);
    const second = JSON.parse(fresh.out) as Enrollment;
    expect(second.sub).toBe(issued.sub);
    expect(await consumeEnrollment(issued.code)).toBeNull();
    const race = await Promise.all([consumeEnrollment(second.code), consumeEnrollment(second.code)]);
    expect(race.filter(Boolean)).toEqual([issued.sub]);
    expect(await consumeEnrollment(second.code)).toBeNull();
    const audit = await q().select().from(auditEvents);
    expect(audit).toContainEqual(
      expect.objectContaining({ actorLabel: "operator", action: "native.recover" }),
    );
    const saved = JSON.stringify([audit, await q().select().from(nativeIdentities)]);
    expect(saved).not.toContain(issued.code);
    expect(saved).not.toContain(second.code);
    expect((await post({ id: issued.userId }, "/identities/" + issued.sub + "/recover")).status).toBe(403);
  });

  it("requires independent approval for an active person and invalidates codes, sessions and keys permanently on offboarding", async () => {
    const actor = await makeUser("admin");
    const person = await makePerson();
    const path = "/people/" + person.id + "/enroll";
    expect((await post(actor, path)).status).toBe(409);
    await q().update(people).set({ status: "active" });
    expect((await post(actor, path, {})).status).toBe(422);
    const issued = await post(actor, path);
    expect(issued.status).toBe(201);
    const { sub, code } = issued.body as Enrollment;
    expect((await post(actor, path)).status).toBe(409);
    const prior = await nativeAccount(sub);
    expect(prior).toMatchObject({ name: "Ada Lovelace", email: person.workEmail });
    expect(await nativeAccount(sub, config().OIDC_CLIENT_ID)).toBeNull();
    const user = await makeUser("viewer", undefined, { oidcSubject: sub, personId: person.id });
    await q()
      .insert(sessions)
      .values({ id: "old", userId: user.id, expiresAt: new Date(Date.now() + 60000) });
    await q().insert(nativeCredentials).values({ id: "old", sub, data: {} });
    const recovered = await post(actor, "/identities/" + sub + "/recover");
    expect(recovered.status).toBe(200);
    expect(await consumeEnrollment(code)).toBeNull();
    expect((await nativeAccount(sub))?.revision).not.toBe(prior?.revision);
    expect(await q().select().from(nativeCredentials)).toEqual([]);
    expect(await q().select().from(sessions)).toEqual([]);
    await q().insert(nativeCredentials).values({ id: "new", sub, data: {} });
    await startWorkflow(person.id, "offboarding", { actor });
    expect(await q().select().from(nativeCredentials)).toEqual([]);
    await q().update(people).set({ status: "active" });
    expect(await nativeAccount(sub)).toBeNull();
    expect(await consumeEnrollment(recovered.body.code)).toBeNull();
    const again = await post(actor, "/identities/" + sub + "/recover");
    expect(again.body.sub).toBe(sub);
    await q()
      .update(nativeIdentities)
      .set({ codeExpiresAt: new Date(0) });
    expect(await consumeEnrollment(again.body.code)).toBeNull();
  });

  it("protects privileged people across revocation, reissue and staff assignment without matching email", async () => {
    const first = await bootstrap();
    const owner = { id: first.userId };
    const admin = await makeUser("admin");
    const person = await makePerson({ status: "active" });
    const user = await makeUser("superadmin", "another@example.invalid", { personId: person.id });
    const path = "/people/" + person.id + "/enroll";
    expect((await post(admin, path)).status).toBe(403);
    const { sub } = (await post(owner, path)).body as Enrollment;
    const identity = "/identities/" + sub;
    expect(await nativeAccount(sub, "iam")).toBeNull();
    expect(
      (await post(admin, identity + "/link", { ...verify, userId: user.id, role: user.role })).status,
    ).toBe(403);
    expect(
      (await post(owner, identity + "/link", { ...verify, userId: user.id, role: "viewer" })).status,
    ).toBe(409);
    expect(
      (await post(owner, identity + "/link", { ...verify, userId: user.id, role: user.role })).status,
    ).toBe(200);
    expect(await nativeAccount(sub, "iam")).toMatchObject({ sub, email: person.workEmail });
    expect((await post(user, identity + "/recover")).status).toBe(403);
    expect((await post(admin, identity + "/recover")).status).toBe(403);
    expect((await post(owner, identity + "/revoke")).status).toBe(200);
    await q().update(users).set({ role: "viewer" }).where(eq(users.id, user.id));
    expect((await post(admin, identity + "/recover")).status).toBe(403);
    expect((await post(owner, identity + "/recover")).status).toBe(200);
  });

  it("enforces protected recovery even without local IAM admin rights", async () => {
    const owner = await makeUser("superadmin");
    const actor = await makeUser("admin");
    const person = await makePerson({ status: "active" });
    const path = "/people/" + person.id + "/enroll";
    expect((await post(actor, path, { ...verify, privileged: true })).status).toBe(403);
    const issued = await post(owner, path, { ...verify, privileged: true });
    expect(issued.status).toBe(201);
    expect((await post(actor, "/identities/" + issued.body.sub + "/recover")).status).toBe(403);
  });

  it("allows local test clients only in development", async () => {
    const actor = await makeUser("superadmin");
    const team = await makeTeam([]);
    const base = clientInput(team.id);
    for (const host of ["127.0.0.1", "[::1]", "app.localhost"]) {
      const input = { ...base, redirectUri: "https://" + host + "/callback", backchannelUri: null };
      overrideConfigForTests({ isDevelopment: false });
      expect((await post(actor, "/clients", input)).status).toBe(422);
      overrideConfigForTests({ isDevelopment: true });
      expect((await post(actor, "/clients", input)).status).toBe(201);
    }
  });

  it("rejects privileged role changes before protection and rejects relinking by email", async () => {
    const first = await bootstrap();
    const owner = { id: first.userId };
    const person = await makePerson({ status: "active" });
    const user = await makeUser("viewer", person.workEmail!, { personId: person.id });
    const { sub } = (await post(owner, "/people/" + person.id + "/enroll")).body as Enrollment;
    const identity = "/identities/" + sub;
    expect(await nativeAccount(sub, "iam")).toBeNull();
    expect(
      (await post(owner, identity + "/link", { ...verify, userId: user.id, role: user.role })).status,
    ).toBe(200);
    const promotion = {
      email: user.email,
      role: "admin",
      isActive: true,
      personId: person.id,
      displayName: "",
    };
    const edit = (body: unknown) => request("PUT", "/api/v1/users/" + user.id, { user: owner, body });
    expect((await edit(promotion)).status).toBe(409);
    expect((await edit({ ...promotion, personId: null, role: "viewer" })).status).toBe(409);
    expect((await post(owner, identity + "/recover", { ...verify, privileged: true })).status).toBe(200);
    expect((await edit(promotion)).status).toBe(200);
    expect(await nativeAccount(sub, "iam")).toMatchObject({ sub });
    expect((await cli(["recover", "--id", String(user.id)])).result).toBe(0);
    await q().update(users).set({ isActive: false }).where(eq(users.id, user.id));
    expect((await cli(["recover", "--id", String(user.id)])).result).toBe(1);
  });

  it("reveals the secret once and limits access and projected groups to reviewed rules", async () => {
    const actor = await makeUser("superadmin");
    const admin = await makeUser("admin");
    const team = await makeTeam([]);
    const [profile] = await q().insert(accessProfiles).values({ name: "Staff" }).returning();
    const person = await makePerson({ status: "active", teamId: team.id, accessProfileId: profile!.id });
    const { sub } = (await post(actor, "/people/" + person.id + "/enroll")).body as Enrollment;
    const input = clientInput(team.id);
    expect((await post(admin, "/clients", input)).status).toBe(403);
    for (const invalid of [
      { redirectUri: "https://app.example.invalid/*" },
      { redirectUri: "http://app.example.invalid/callback" },
      { backchannelUri: "https://other.example.invalid/" },
      { scopes: ["openid"] },
      { rules: [] },
    ])
      expect((await post(actor, "/clients", { ...input, ...invalid })).status).toBe(422);
    const registered = await post(actor, "/clients", {
      ...input,
      rules: [...input.rules, { source: "profile", id: profile!.id, groups: ["Member"] }],
    });
    expect(registered.status).toBe(201);
    const { id, secret } = registered.body as { id: string; secret: string };
    expect(secret).toBeTruthy();
    expect((await nativeClient(id))?.secret).toBe(secret);
    expect(JSON.stringify(await q().select().from(nativeClients))).not.toContain(secret);
    expect(JSON.stringify(await q().select().from(auditEvents))).not.toContain(secret);
    expect((await list(actor)).text).not.toContain(secret);
    expect((await list(admin)).body.clients).toEqual([]);
    const before = await nativeAccount(sub, id);
    expect(before?.groups).toEqual(["Engineering", "Member"]);
    await q().delete(personTeams);
    const after = await nativeAccount(sub, id);
    expect(after?.groups).toEqual(["Member"]);
    expect(after?.revision).not.toBe(before?.revision);
    await q().update(people).set({ accessProfileId: null });
    expect(await nativeAccount(sub, id)).toBeNull();
    await q().insert(personTeams).values({ personId: person.id, teamId: team.id });
    expect(
      (
        await request("PUT", base + "/clients/" + id, {
          user: actor,
          body: { ...input, logoutUri: "https://else.example.invalid/" },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await request("PUT", base + "/clients/" + id, {
          user: actor,
          body: { ...input, scopes: ["openid"], rules: [{ source: "team", id: team.id, groups: [] }] },
        })
      ).status,
    ).toBe(200);
    expect(await nativeAccount(sub, id)).toMatchObject({ groups: [], name: "", email: "" });
    expect((await post(actor, "/clients/" + id + "/disable")).status).toBe(200);
    expect(await nativeClient(id)).toBeNull();
    expect(await nativeAccount(sub, id)).toBeNull();
  });

  it("signs people out of an app only when their own rights in it change", async () => {
    const actor = await makeUser("superadmin");
    const team = await makeTeam([]);
    const second = await makeTeam([], "Platform");
    const other = await makeTeam([], "Sales");
    const join = (personId: number, teamId: number) => q().insert(personTeams).values({ personId, teamId });
    const enroll = async (teamId: number, workEmail: string) => {
      const person = await makePerson({ status: "active", teamId, workEmail });
      const { sub } = (await post(actor, "/people/" + person.id + "/enroll")).body as Enrollment;
      return { person, sub };
    };
    const one = await enroll(team.id, "one@example.invalid");
    const two = await enroll(other.id, "two@example.invalid");
    const rule = (id: number, ...groups: string[]) => ({ source: "team", id, groups });
    const input = { ...clientInput(team.id), rules: [rule(team.id, "Engineering"), rule(other.id, "Sales")] };
    const { id } = (await post(actor, "/clients", input)).body as { id: string };
    const save = async (change: object) =>
      expect(
        (await request("PUT", base + "/clients/" + id, { user: actor, body: { ...input, ...change } }))
          .status,
      ).toBe(200);
    const revisions = async () => [
      (await nativeAccount(one.sub, id))?.revision,
      (await nativeAccount(two.sub, id))?.revision,
    ];
    const [first, sales] = await revisions();
    expect(first).toBeTruthy();
    expect(sales).toBeTruthy();

    // Saved without a change, renamed, and one more team with the same group, which the person joins.
    await save({});
    await save({ name: "Renamed" });
    const rules = [...input.rules, rule(second.id, "Engineering")];
    await save({ rules });
    await join(one.person.id, second.id);
    expect(await revisions()).toEqual([first, sales]);

    // Other groups for one team sign out only its people.
    await save({
      rules: [rule(team.id, "Support"), rule(other.id, "Sales"), rule(second.id, "Engineering")],
    });
    const [changed, untouched] = await revisions();
    expect(changed).toBeTruthy();
    expect(changed).not.toBe(first);
    expect(untouched).toBe(sales);

    // No team left that may sign in: no access, whatever the app remembers.
    await save({ rules: [rule(other.id, "Sales")] });
    expect(await revisions()).toEqual([undefined, sales]);

    // The app may no longer receive groups: what it knows about everyone's rights is void.
    await save({ scopes: ["openid", "profile", "email"], rules: [rule(other.id)] });
    const [, withoutGroups] = await revisions();
    expect(withoutGroups).toBeTruthy();
    expect(withoutGroups).not.toBe(sales);
  });
});
