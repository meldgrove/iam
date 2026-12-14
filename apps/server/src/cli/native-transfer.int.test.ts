import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { overrideConfigForTests, resetConfigForTests } from "../config";
import {
  auditEvents,
  connections,
  nativeClients,
  nativeCredentials,
  nativeIdentities,
  people,
  sessions,
  staffRevisions,
  users,
} from "../db/schema";
import { q } from "../db/tx";
import { consumeEnrollment, nativeAccount } from "../native/directory";
import { makeConnection, makePerson, makeUser, useEngineFixtures } from "../test/fixtures";
import { runNative } from "./native";

const issuer = "https://sso.example.invalid/realms/staff";
const policy = {
  issuer,
  clientId: "old-client",
  mode: "local",
  directory: null,
  maxAgeSeconds: 600,
} as const;
const subject = "external-subject";
function external() {
  overrideConfigForTests({
    IAM_NATIVE: false,
    oidcIssuer: issuer,
    oidcIssuerConfigured: issuer,
    OIDC_CLIENT_ID: policy.clientId,
  });
}

async function cli(args: string[], exit = 0) {
  let out = "",
    error = "";
  const result = await runNative(args, {
    readStdin: async () => "",
    out: (chunk) => {
      out += chunk;
    },
    err: (chunk) => {
      error += chunk;
    },
  });
  expect(result, error).toBe(exit);
  if (exit) expect(out).toBe("");
  return out ? JSON.parse(out) : null;
}

describe("standalone superadmin transfer", () => {
  useEngineFixtures();
  beforeEach(async () => {
    const user = await makeUser("superadmin", undefined, { oidcSubject: subject });
    await q()
      .insert(staffRevisions)
      .values({ policy, links: [{ userId: user.id, subject, role: "superadmin" }] });
    overrideConfigForTests({
      IAM_NATIVE: true,
      oidcIssuer: "https://login.example.invalid",
      oidcIssuerConfigured: "https://login.example.invalid",
      OIDC_CLIENT_ID: "iam",
      oidcEnabled: true,
      READ_ONLY: true,
    });
  });
  afterEach(resetConfigForTests);

  it("preserves the independent user, ends sessions, limits access to IAM and restores the exact former mapping", async () => {
    const person = await makePerson({ workEmail: "superadmin@example.invalid" });
    const connection = await makeConnection();
    await q()
      .insert(sessions)
      .values({ id: "before", userId: 1, expiresAt: new Date(Date.now() + 60000) });
    const plan = await cli(["plan"]);
    expect(plan).toMatchObject({
      userId: 1,
      from: policy,
      to: { native: true, mode: "local", clientId: "iam" },
    });
    expect(plan.code).toBeUndefined();
    expect(await q().select().from(nativeIdentities)).toHaveLength(0);
    expect(await q().select().from(sessions)).toHaveLength(1);
    const apply = ["apply", "--review", plan.review];
    const switched = await cli(apply);
    await cli(apply, 1);
    expect(switched.sub).not.toBe(subject);
    expect(await q().select().from(sessions)).toHaveLength(0);
    expect(await consumeEnrollment(switched.code)).toBe(switched.sub);
    expect(await consumeEnrollment(switched.code)).toBeNull();
    expect(await nativeAccount(switched.sub, "iam")).toMatchObject({ protected: true });
    expect(await nativeAccount(switched.sub, "other")).toBeNull();
    expect(await q().select().from(users)).toMatchObject([
      { id: 1, role: "superadmin", personId: null, oidcSubject: switched.sub },
    ]);
    expect(await q().select().from(people)).toEqual([person]);
    expect(await q().select().from(connections)).toEqual([connection]);
    const replacement = await cli(["recover", "--id", "1"]);
    await q().insert(nativeCredentials).values({ id: "passkey", sub: switched.sub, data: {} });
    await q()
      .insert(sessions)
      .values({ id: "during", userId: 1, expiresAt: new Date(Date.now() + 60000) });
    const rollback = ["rollback", "--revision", switched.revision];
    await cli(rollback, 1);
    external();
    await cli(["rollback", "--revision", plan.revision], 1);
    overrideConfigForTests({ OIDC_CLIENT_ID: "wrong" });
    await cli(rollback, 1);
    external();
    await cli(rollback);
    await cli(rollback, 1);
    expect(await q().select().from(sessions)).toHaveLength(0);
    expect(await q().select().from(nativeCredentials)).toHaveLength(0);
    expect(await q().select().from(nativeIdentities)).toHaveLength(0);
    expect(await q().select().from(users)).toMatchObject([
      { id: 1, role: "superadmin", personId: null, oidcSubject: subject },
    ]);
    expect(await q().select().from(staffRevisions).where(eq(staffRevisions.active, true))).toMatchObject([
      { policy },
    ]);
    const audit = JSON.stringify(await q().select().from(auditEvents));
    expect(audit).toContain("native.apply");
    expect(audit).toContain("native.rollback");
    expect(audit).not.toContain(switched.code);
    expect(audit).not.toContain(replacement.code);
  });

  it("rejects stale reviews, linked or disabled users and a second app user", async () => {
    const { review } = await cli(["plan"]);
    await q().update(users).set({ email: "changed@example.invalid" });
    await cli(["apply", "--review", review], 1);
    await q()
      .update(users)
      .set({ personId: (await makePerson()).id });
    await cli(["plan"], 1);
    await q().update(users).set({ personId: null, isActive: false });
    await cli(["plan"], 1);
    await q().update(users).set({ isActive: true });
    await makeUser("viewer");
    await cli(["plan"], 1);
    expect(await q().select().from(nativeIdentities)).toHaveLength(0);
  });

  it("serializes two operators and binds approval to the destination", async () => {
    const { review } = await cli(["plan"]);
    const apply = ["apply", "--review", review];
    overrideConfigForTests({ OIDC_CLIENT_ID: "changed-client" });
    await cli(apply, 1);
    overrideConfigForTests({ OIDC_CLIENT_ID: "iam" });
    const issue = () => runNative(apply, { readStdin: async () => "", out: () => {}, err: () => {} });
    expect((await Promise.all([issue(), issue()])).sort()).toEqual([0, 1]);
    expect(await q().select().from(nativeIdentities)).toHaveLength(1);
    expect(await q().select().from(staffRevisions).where(eq(staffRevisions.active, true))).toHaveLength(1);
  });

  it("refuses a different mapping or a new native client on rollback", async () => {
    const { review } = await cli(["plan"]);
    const { revision } = await cli(["apply", "--review", review]);
    external();
    await q().update(users).set({ role: "admin" });
    await cli(["rollback", "--revision", revision], 1);
    await q().update(users).set({ role: "superadmin" });
    await q()
      .insert(nativeClients)
      .values({
        id: "other",
        secret: "encrypted",
        registration: {
          name: "Other",
          redirectUri: "https://app.example.invalid/callback",
          logoutUri: "https://app.example.invalid/logout",
          backchannelUri: null,
          scopes: ["openid"],
          rules: [{ source: "team", id: 1, groups: [] }],
        },
      });
    await cli(["rollback", "--revision", revision], 1);
    expect(await q().select().from(nativeIdentities)).toHaveLength(1);
  });
});
