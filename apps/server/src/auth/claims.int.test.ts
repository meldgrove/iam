import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startWorkflow } from "../engine/lifecycle";
import { makePerson } from "../test/fixtures";
import { runStaff } from "../cli/staff";
import { config, overrideConfigForTests, resetConfigForTests } from "../config";
import { getDb } from "../db/client";
import { auditEvents, sessions, staffRevisions, users } from "../db/schema";
import { createUser, request, resetDatabase, testApp } from "../test/helpers";
import {
  claims,
  DISCOVERY,
  ISSUER,
  setCookie,
  signIn,
  useFakeProvider,
  type FakeProvider,
} from "../test/fake-provider";
import { resetDiscoveryCache } from "./oidc";
import { expiredSwitchGroups, switchAccess, switchIdentity } from "../switch-access";
import { userForClaims, userForSignIn } from "./claims";

const policy = { issuer: ISSUER, clientId: "iam", mode: "local", maxAgeSeconds: 120 };
const bootstrap = { email: "ada@example.invalid", subject: "subject-1" };
const initial = { policy, bootstrap, links: [] };
const groups = { ...initial, policy: { ...policy, mode: "groups" } };
const me = (session: string | undefined) =>
  request("GET", "/api/v1/me", { headers: { cookie: "iam_session=" + session } });

async function staff(args: string[], body?: unknown, exit = 0) {
  let out = "",
    error = "";
  const result = await runStaff(args, {
    readStdin: async () => JSON.stringify(body),
    out: (chunk) => {
      out += chunk;
    },
    err: (chunk) => {
      error += chunk;
    },
  });
  expect(result, error).toBe(exit);
  return out ? JSON.parse(out) : null;
}
async function apply(input: unknown) {
  const { review } = await staff(["plan"], input);
  return staff(["apply", "--review", review], input);
}
const mapping = (userId: number, subject = "subject-1") => ({ policy, links: [{ userId, subject }] });

describe("reviewed staff identities", () => {
  let provider: FakeProvider;
  let restore: () => void;
  beforeAll(() => {
    ({ provider, restore } = useFakeProvider());
  });
  afterAll(() => restore());
  beforeEach(async () => {
    await resetDatabase();
    resetConfigForTests();
    resetDiscoveryCache();
    provider.discovery = DISCOVERY;
    provider.userInfo = claims();
    provider.idToken = {};
    overrideConfigForTests({ adminGroups: ["/iam/admins"], viewerGroups: ["/iam/viewers"] });
  });

  it("starts locked, previews without writes, then requires the exact reviewed bootstrap", async () => {
    expect((await request("GET", "/api/v1/auth-config")).body.oidcEnabled).toBe(false);
    expect((await testApp().request("/oidc/authenticate/")).headers.get("location")).toBe(
      "/login?error=unavailable",
    );
    const { review } = await staff(["plan"], initial);
    expect(await getDb().$count(users)).toBe(0);
    await staff(
      ["apply", "--review", review],
      { ...initial, bootstrap: { ...bootstrap, subject: "another" } },
      1,
    );
    expect(await getDb().$count(staffRevisions)).toBe(0);
    await staff(["apply", "--review", review], initial);
    const { session } = await signIn(provider);
    expect((await me(session)).body).toMatchObject({ role: "admin", email: bootstrap.email });
    await staff(["plan"], initial, 1);
    expect((await staff(["status"])).people).toEqual([expect.objectContaining({ id: 1, linked: true })]);
  });

  it("requires explicit superadmin approval and checks current mapped identity without a session", async () => {
    const identity = { issuer: ISSUER, subject: bootstrap.subject };
    await apply(initial);
    expect(await switchAccess(identity)).toBe("user");
    expect(await switchAccess({ ...identity, issuer: ISSUER + "/other" })).toBeNull();
    expect(await switchIdentity("1")).toEqual(identity);
    await apply({ policy, links: [{ userId: 1, subject: bootstrap.subject, role: "superadmin" }] });
    expect(await switchAccess(identity)).toBe("superadmin");
    expect((await me((await signIn(provider)).session)).body).toMatchObject({
      role: "superadmin",
      isAdmin: true,
    });
    await getDb().update(users).set({ isActive: false });
    expect(await switchAccess(identity)).toBeNull();
    expect(await switchIdentity("1")).toBeNull();
  });

  it("requires fresh provider evidence and a reviewed superadmin group", async () => {
    const identity = { issuer: ISSUER, subject: bootstrap.subject };
    overrideConfigForTests({ superadminGroups: ["/iam/superadmins"] });
    await apply(groups);
    expect(await switchAccess(identity)).toBeNull();
    provider.userInfo = claims({ groups: ["/iam/admins", "/iam/superadmins"] });
    expect((await me((await signIn(provider)).session)).body.role).toBe("admin");
    await getDb()
      .update(users)
      .set({ directoryExpiresAt: new Date(1) });
    expect(await expiredSwitchGroups(identity)).toEqual(["/iam/admins", "/iam/viewers"]);
    const approved = {
      policy: groups.policy,
      links: [{ userId: 1, subject: bootstrap.subject, allowSuperadmin: true }],
    };
    await apply(approved);
    expect((await me((await signIn(provider)).session)).body.role).toBe("superadmin");
    await getDb().delete(sessions);
    expect(await switchAccess(identity)).toBe("superadmin");
    await getDb()
      .update(users)
      .set({ directoryExpiresAt: new Date(1) });
    expect(await switchAccess(identity)).toBeNull();
    expect(await expiredSwitchGroups(identity)).toContain("/iam/superadmins");
    expect(await expiredSwitchGroups({ ...identity, issuer: ISSUER + "/other" })).toEqual([]);
    provider.userInfo = claims({ groups: ["/iam/admins"] });
    await signIn(provider);
    expect(await switchAccess(identity)).toBe("user");
    const { revision } = await apply({
      policy: groups.policy,
      links: [{ userId: 1, subject: bootstrap.subject }],
    });
    await staff(["rollback", "--revision", revision], undefined, 1);
    provider.userInfo = claims({ groups: ["/iam/superadmins"] });
    expect((await signIn(provider)).session).toBeUndefined();
    provider.userInfo = claims({ groups: [] });
    await signIn(provider);
    expect(await switchAccess(identity)).toBeNull();
    expect(await expiredSwitchGroups(identity)).toEqual([]);
  });

  it("requires a reviewed subject for a superadmin-only provider", async () => {
    overrideConfigForTests({ superadminGroups: ["/iam/superadmins"], adminGroups: [] });
    await staff(["plan"], groups, 1);
    await staff(["plan"], { ...initial, bootstrap: { ...bootstrap, allowSuperadmin: true } }, 1);
    await apply({ ...groups, bootstrap: { ...bootstrap, allowSuperadmin: true } });
    provider.userInfo = claims({ groups: ["/iam/superadmins"] });
    expect((await me((await signIn(provider)).session)).body.role).toBe("superadmin");
  });

  it("never restores revoked superadmin access by rolling back a staff review", async () => {
    await apply({ ...initial, bootstrap: { ...bootstrap, role: "superadmin" } });
    const { revision } = await apply({
      policy,
      links: [{ userId: 1, subject: bootstrap.subject, role: "admin" }],
    });
    await staff(["rollback", "--revision", revision], undefined, 1);
    expect(await switchAccess({ issuer: ISSUER, subject: bootstrap.subject })).toBe("user");
  });

  it("denies a verified recycled address and an unassigned group administrator, even on concurrent callbacks", async () => {
    await apply(groups);
    provider.userInfo = claims({ sub: "another", groups: ["/iam/admins"] });
    provider.idToken = { claims: { sub: "another" } };
    const attempts = await Promise.all([signIn(provider), signIn(provider)]);
    expect(attempts.map((a) => a.session)).toEqual([undefined, undefined]);
    expect(await getDb().$count(users)).toBe(1);
    expect(await getDb().$count(sessions)).toBe(0);
  });

  it("ignores an email change, takes local roles only from an assignment and revokes sessions on edits", async () => {
    const admin = await createUser("admin");
    const other = await createUser("viewer", bootstrap.email);
    await staff(["plan"], mapping(admin.id), 1);
    await apply({ ...mapping(admin.id), unassigned: [other.id] });
    const { session: adminSession } = await signIn(provider);
    expect((await me(adminSession)).body.email).toBe(admin.email);
    const linked = { policy, links: [...mapping(admin.id).links, { userId: other.id, subject: "viewer" }] };
    await apply(linked);
    expect((await me(adminSession)).status).toBe(401);
    const { session } = await signIn(provider);
    provider.userInfo = claims({ sub: "viewer", groups: ["/iam/admins"] });
    provider.idToken = { claims: { sub: "viewer" } };
    const viewer = (await signIn(provider)).session;
    expect((await me(viewer)).body.role).toBe("viewer");
    const update = await request("PUT", "/api/v1/users/" + other.id, {
      headers: { cookie: "iam_session=" + session },
      body: { email: other.email, displayName: "", isActive: true, personId: null, role: "approver" },
    });
    expect(update.status).toBe(200);
    expect((await me(viewer)).status).toBe(401);
    expect((await me((await signIn(provider)).session)).body.role).toBe("approver");
  });

  it("uses the mapped user ID for offboarding and ends all its sessions", async () => {
    const person = await makePerson({ status: "active" });
    const admin = await createUser("admin");
    const viewer = await createUser("viewer", bootstrap.email, { personId: person.id });
    await apply({ policy, links: [...mapping(viewer.id).links, { userId: admin.id, subject: "admin" }] });
    const { session } = await signIn(provider);
    expect((await me(session)).body.id).toBe(viewer.id);
    await startWorkflow(person.id, "offboarding", { actor: admin });
    expect((await me(session)).status).toBe(401);
    expect((await signIn(provider)).session).toBeUndefined();
    expect((await staff(["status"])).people[1]).toMatchObject({ active: false, personId: person.id });
  });

  it("rejects manual override of provider roles and never forwards an old token to a replacement provider", async () => {
    const admin = await createUser("admin");
    const viewer = await createUser("viewer");
    await apply({
      policy: groups.policy,
      links: [...mapping(admin.id).links, { userId: viewer.id, subject: "viewer" }],
    });
    provider.userInfo = claims({ groups: ["/iam/admins"] });
    const { session } = await signIn(provider);
    const headers = { cookie: "iam_session=" + session };
    const update = await request("PUT", "/api/v1/users/" + viewer.id, {
      headers,
      body: { email: viewer.email, displayName: "", isActive: true, personId: null, role: "admin" },
    });
    expect(update.status).toBe(409);
    expect(update.text).toContain("directory_role");
    overrideConfigForTests({ oidcIssuerConfigured: ISSUER + "/next" });
    const logout = await request("POST", "/api/v1/auth/logout", { headers });
    expect(logout.body.redirect).toBe("http://localhost:8000/login/");
    expect(await getDb().$count(sessions)).toBe(0);
  });

  it("revokes existing sessions after a role change, removed or malformed groups and refuses local fallback", async () => {
    await apply(groups);
    provider.userInfo = claims({ groups: ["/iam/admins"] });
    const { session } = await signIn(provider);
    expect((await me(session)).body.role).toBe("admin");
    provider.userInfo = claims({ groups: ["/iam/viewers"] });
    const { session: viewer } = await signIn(provider);
    expect((await me(viewer)).body.role).toBe("viewer");
    expect((await me(session)).status).toBe(401);
    expect(await getDb().$count(auditEvents, eq(auditEvents.action, "user.signed_in"))).toBe(1);
    provider.userInfo = claims({ groups: [] });
    expect((await signIn(provider)).session).toBeUndefined();
    expect((await me(viewer)).status).toBe(401);
    provider.userInfo = claims({ groups: ["/iam/admins", 42] });
    expect((await signIn(provider)).session).toBeUndefined();
    await staff(["plan"], mapping(1), 1);
    await apply({ policy, links: [{ userId: 1, subject: bootstrap.subject, role: "admin" }] });
    expect((await signIn(provider)).session).toBeTruthy();
  });

  it("bounds recovery after a directory outage and requires a fresh ID token and UserInfo", async () => {
    await apply(groups);
    const now = Math.floor(Date.now() / 1000);
    provider.userInfo = claims({ groups: ["/iam/admins"], iat: now + 1000, exp: now + 1000 });
    provider.idToken = { claims: { iat: now - 110 } };
    const { session } = await signIn(provider);
    const [row] = await getDb().select().from(sessions);
    expect(row?.expiresAt.getTime()).toBe((now + 10) * 1000);
    resetDiscoveryCache();
    provider.discovery = new TypeError("fetch failed");
    expect((await testApp().request("/oidc/authenticate/")).headers.get("location")).toBe(
      "/login?error=unavailable",
    );
    await getDb()
      .update(sessions)
      .set({ expiresAt: new Date(1) });
    expect((await me(session)).status).toBe(401);
    provider.discovery = DISCOVERY;
    provider.idToken = { claims: { iat: now - 121 } };
    expect((await signIn(provider)).session).toBeUndefined();
    provider.idToken = {};
    provider.userInfo = claims();
    expect((await signIn(provider)).session).toBeUndefined();
    provider.userInfo = claims({ groups: ["/iam/admins"] });
    const fresh = (await signIn(provider)).session;
    expect((await me(fresh)).status).toBe(200);
    overrideConfigForTests({ adminGroups: [], NODE_ENV: "development", DEV_LOGIN: true });
    expect((await me(fresh)).status).toBe(401);
    expect((await request("GET", "/api/v1/auth-config")).body).toMatchObject({
      devLogin: false,
      oidcEnabled: false,
    });
  });

  it("rejects ambiguous legacy links, stale reviews and a transfer of an old subject", async () => {
    const a = await createUser("admin", undefined, { oidcSubject: "legacy" });
    const b = await createUser("viewer");
    await staff(
      ["plan"],
      {
        policy,
        links: [
          { userId: a.id, subject: "admin" },
          { userId: b.id, subject: "legacy" },
        ],
      },
      1,
    );
    await staff(
      ["plan"],
      {
        policy,
        links: [
          { userId: a.id, subject: "same" },
          { userId: b.id, subject: "same" },
        ],
      },
      1,
    );
    await staff(["plan"], { ...mapping(a.id), unassigned: [a.id, b.id] }, 1);
    const first = { ...mapping(a.id, "interim"), unassigned: [b.id] };
    const { review } = await staff(["plan"], first);
    await getDb().update(users).set({ role: "approver" }).where(eq(users.id, b.id));
    await staff(["apply", "--review", review], first, 1);
    await apply(first);
    await apply({ ...mapping(a.id, "updated"), unassigned: [b.id] });
    await staff(
      ["plan"],
      {
        policy,
        links: [
          { userId: a.id, subject: "updated" },
          { userId: b.id, subject: "legacy" },
        ],
      },
      1,
    );
  });

  it("scopes a reviewed legacy subject to its former issuer, including on a direct replacement", async () => {
    const former = ISSUER + "/old";
    const original = await createUser("admin", undefined, { oidcSubject: "subject-1" });
    const replacement = await createUser("viewer");
    const plan = {
      policy,
      links: [
        { userId: original.id, subject: "new-admin" },
        { userId: replacement.id, subject: "subject-1" },
      ],
    };
    await staff(["plan"], plan, 1);
    await staff(["plan"], { ...plan, legacyIssuer: ISSUER }, 1);
    await apply({ ...plan, legacyIssuer: former });
    expect((await me((await signIn(provider)).session)).body.id).toBe(replacement.id);
    await staff(["plan"], { ...plan, legacyIssuer: former }, 1);
    overrideConfigForTests({ oidcIssuerConfigured: former });
    await staff(["plan"], { ...plan, policy: { ...policy, issuer: former } }, 1);
    const { revision } = await apply({
      policy: { ...policy, issuer: former },
      links: [{ userId: original.id, subject: "subject-1" }],
      unassigned: [replacement.id],
    });
    const now = Math.floor(Date.now() / 1000);
    const identity = await userForClaims(
      { iss: former, sub: "subject-1", iat: now, exp: now + 60 },
      revision,
    );
    expect(identity?.user.id).toBe(original.id);
  });

  it.each([true, false])("preserves role removal after cutover (assigned: %s)", async (assigned) => {
    const primary = await createUser("admin");
    const secondary = await createUser("admin", "second@example.invalid");
    const roster = {
      policy,
      links: [...mapping(primary.id).links, { userId: secondary.id, subject: "secondary" }],
    };
    await apply(roster);
    const { revision } = await apply({
      ...(assigned ? roster : { ...mapping(primary.id), unassigned: [secondary.id] }),
      policy: { ...policy, maxAgeSeconds: 300 },
    });
    await getDb().update(users).set({ role: "viewer" }).where(eq(users.id, secondary.id));
    await staff(["rollback", "--revision", revision], undefined, 1);
    expect((await staff(["status"])).people[1].role).toBe("viewer");
  });

  it("rehearses a provider replacement and audited rollback, keeping disabled accounts and invalidating old sign-ins", async () => {
    const admin = await createUser("admin");
    const disabled = await createUser("approver", undefined, { isActive: false });
    const links = [...mapping(admin.id).links, { userId: disabled.id, subject: "suspended" }];
    const { revision: old } = await apply({ policy, links });
    const { session } = await signIn(provider);
    const pending = await testApp().request("/oidc/authenticate/");
    const { code, state } = provider.authorize(pending.headers.get("location")!);
    const cookie = "iam_oidc=" + setCookie(pending, "iam_oidc");
    const issuer = ISSUER + "/next";
    overrideConfigForTests({ oidcIssuerConfigured: issuer });
    expect((await me(session)).status).toBe(401);
    const { revision } = await apply({
      policy: { ...policy, issuer },
      links: links.map((link) => ({ ...link, subject: "new-" + link.subject })),
    });
    expect(await getDb().$count(sessions)).toBe(0);
    const now = Math.floor(Date.now() / 1000);
    const token = { iss: issuer, sub: "new-subject-1", iat: now, exp: now + 60 };
    expect((await userForClaims(token, revision))?.user.id).toBe(admin.id);
    expect(await userForClaims({ ...token, sub: "new-suspended" }, revision)).toBeNull();
    expect(await userForClaims({ ...token, iss: ISSUER }, revision)).toBeNull();
    await staff(["rollback", "--revision", revision], undefined, 1);
    overrideConfigForTests({ oidcIssuerConfigured: ISSUER });
    const restored = await staff(["rollback", "--revision", revision]);
    expect(restored.revision).not.toEqual(old);
    expect(
      (
        await testApp().request("/oidc/callback/?state=" + state + "&code=" + code, { headers: { cookie } })
      ).headers.get("location"),
    ).toBe("/login?error=denied");
    expect((await me((await signIn(provider)).session)).body.id).toBe(admin.id);
    expect((await staff(["status"])).people[1]).toMatchObject({
      id: disabled.id,
      active: false,
      linked: true,
    });
    expect(await getDb().$count(auditEvents, eq(auditEvents.action, "staff.rollback"))).toBe(1);
  });

  it("keeps a staff session for staff who sign in to My access of the bundled sign-in", async () => {
    const approved = await createUser("admin", "ada@example.invalid", { oidcSubject: "101" });
    const member = await createUser("viewer", "ben@example.invalid", { oidcSubject: "102" });
    overrideConfigForTests({ IAM_BUNDLED: true });
    const [revision] = await getDb()
      .insert(staffRevisions)
      .values({
        policy: { ...policy, mode: "local", directory: null, bundled: config().APP_URL },
        links: [
          { userId: approved.id, subject: "101", role: "admin" },
          { userId: member.id, subject: "102", role: "viewer" },
        ],
      })
      .returning();
    await getDb().execute(
      sql`CREATE TABLE bundled_accounts(user_id bigint,subject text,iam_access boolean);CREATE TABLE bundled_access(subject text,issuer text,client text)`,
    );
    try {
      await getDb().execute(
        sql`INSERT INTO bundled_accounts VALUES (${approved.id},'101',true),(${member.id},'102',false)`,
      );
      await getDb().execute(
        sql`INSERT INTO bundled_access SELECT subject,${config().oidcIssuer},${config().OIDC_CLIENT_ID} FROM bundled_accounts`,
      );
      const now = Math.floor(Date.now() / 1000);
      const signedIn = (sub: string, myAccess: boolean) =>
        userForSignIn({ iss: ISSUER, sub, iat: now, exp: now + 60 }, revision!.id, myAccess);
      // Verifying a passkey on My access must not cost staff the rest of IAM.
      expect(await signedIn("101", true)).toMatchObject({ personal: false, user: { id: approved.id } });
      expect(await signedIn("101", false)).toMatchObject({ personal: false, user: { id: approved.id } });
      // Without approval for IAM, a person reaches My access and nothing else.
      expect(await signedIn("102", true)).toMatchObject({ personal: true, user: { id: member.id } });
      expect(await signedIn("102", false)).toBeNull();
      expect(await getDb().$count(auditEvents)).toBe(0);
    } finally {
      await getDb().execute(sql`DROP TABLE bundled_accounts,bundled_access`);
    }
  });
});
