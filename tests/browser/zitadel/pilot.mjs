import { reserve } from "./emergency.mjs";
import { visit, expired, check } from "./clients.mjs";
import { protectedRecovery } from "./protected.mjs";
import { verifyUnlink } from "./unlink.mjs";
import { saveEarlier, verifyRestore } from "./restore.mjs";
import { connectApp } from "./grants.mjs";
import assert from "node:assert/strict";
import { createInterface } from "node:readline/promises";
import { chromium } from "playwright";
import {
  clients,
  endBrowser,
  origin,
  start,
  destroy,
  issue,
  recover,
  api,
  issuer,
  iam,
  hub,
  people,
  staff,
  ready,
  compose,
  sql,
  roster,
} from "./stack.mjs";

const origins = [iam, hub, issuer, ...clients.map(origin)];
const review = process.argv.includes("--review");
let browser;
// Clean up the disposable databases and keys even at a review prompt.
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => {
    try {
      destroy();
    } finally {
      process.exit(1);
    }
  });

async function pause(prompt) {
  if (!review) return;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await terminal.question(prompt + " Press Enter to continue. ");
  } finally {
    terminal.close();
  }
}

async function device(person) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  page.setDefaultTimeout(13_000);
  await ctx.route("**/*", (route) =>
    origins.includes(new URL(route.request().url()).origin) ? route.continue() : route.abort(),
  );

  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  let assertions = 0;
  cdp.on("WebAuthn.credentialAsserted", () => assertions++);
  return { page, req: ctx.request, person, assertions: () => assertions };
}

// Retain the pre-withdrawal cookies in memory. An intervening 401 might
// clear the real browser's cookie and hide a restored session.
async function savedCookies({ req }) {
  const { cookies } = await req.storageState();
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    storageState: { cookies, origins: [] },
  });
  return { req: context.request };
}

async function current(device, app, status = 200) {
  const response = await device.req.get(app + "/api/v1/me", { maxRedirects: 0 });
  assert.equal(response.status(), status, app);
  if (status === 200) return response.json();
}
async function enroll(device, approver, reviewed = false) {
  const { person, page, req } = device;
  await ready(async () => (await page.goto(issuer + "/enroll"))?.ok());
  if (!reviewed) await pause("Review the enrollment page before the pilot enters the code.");
  if (approver) await freshSignIn(approver);
  const { code, passkeyId } = await issue(person.sub, approver);
  const rejected = await req.post(issuer + "/enroll/start", { headers: { origin: hub }, data: { code } });
  assert.equal(rejected.status(), 403);
  await page.getByLabel("Enrollment code").fill(code);
  await page.locator("button").click();
  await page.getByText("Passkey created.", { exact: false }).waitFor();
  assert.ok(page.url() === issuer + "/enroll");
  const replay = await req.post(issuer + "/enroll/start", { headers: { origin: issuer }, data: { code } });
  assert.equal(replay.status(), 403);
  await current(device, iam, 401);
  await current(device, hub, 401);
  if (approver) assert.deepEqual(await recover(approver, person.sub, true), { confirmed: passkeyId });
  console.log("One-time enrollment completed. Both apps still require sign-in.");
  return passkeyId;
}

async function signIn(device, approved = true) {
  const { page, person } = device;
  const before = device.assertions();
  await page.goto(iam + "/oidc/authenticate/?next=/api/v1/me");
  assert.equal(new URL(page.url()).origin, issuer);
  const input = page.getByTestId("username-text-input");
  await input.waitFor();
  await page.waitForLoadState("networkidle");
  await input.fill(person.loginName);
  await page.getByTestId("submit-button").click();
  await page.waitForURL(iam + (approved ? "/api/v1/me" : "/login?error=denied"));
  assert.ok(device.assertions() > before);
  if (!approved) return current(device, iam, 401);
  const user = await current(device, iam);
  assert.equal(user.email, person.email);
  console.log("IAM passkey sign-in verified", user.role);
  return user.id;
}
// Keep the virtual passkey and app cookies, but force a new assertion
// after any review pauses. Negative tests must also use fresh proof.
async function freshSignIn(device) {
  await device.page.context().clearCookies({ domain: new URL(issuer).hostname });
  return signIn(device);
}

async function hubLogin(device, approved = true) {
  const before = device.assertions();
  const response = await device.req.post(hub + "/api/auth/sign-in/social", {
    headers: { origin: hub },
    data: { provider: "oidc", callbackURL: "/" },
  });
  assert.equal(response.status(), 200);
  const { url } = await response.json();
  assert.equal(new URL(url).origin, issuer);
  await device.page.goto(url, { waitUntil: "domcontentloaded" });
  await device.page.waitForURL((u) => u.origin === hub && !u.pathname.startsWith("/api/auth/"));
  assert.equal(device.assertions(), before);
  const user = await current(device, hub, approved ? 200 : 401);
  if (approved) {
    assert.equal(user.email, device.person.email);
    console.log("Hub SSO verified", user.role);
    return user.id;
  }
  console.log("Hub refused unassigned identity");
}
async function write(actor, app, path, data, method = "PUT") {
  const response = await actor.req.fetch(app + "/api/v1/" + path, { method, headers: { origin: app }, data });
  assert.equal(response.status(), method === "PUT" ? 200 : 201, path);
  return response.json();
}

async function promptRequired({ page, req }, chooseAccount) {
  await page.goto(iam + "/oidc/authenticate/?next=/api/v1/me");
  // Login V2 may remember the account name after a session is deleted.
  await page.waitForURL((u) => u.origin === issuer && u.pathname === "/ui/v2/login/accounts");
  if (chooseAccount) {
    await page.getByText("member", { exact: true }).click();
    await page.waitForURL((u) => u.origin === issuer && u.pathname === "/ui/v2/login/passkey");
  }
  await current({ req }, iam, 401);
  await current({ req }, hub, 401);
}

// Keep OAuth callback parameters, codes and provider responses out of diagnostics.
let stage = "start";
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, headless: !review });
  const { admin, member, reviewer, unlink } = await start();
  stage = "administrator bootstrap";
  let operator = await device(admin);
  await ready(async () => {
    await current(operator, iam, 401);
    await current(operator, hub, 401);
    return true;
  });
  for (const path of ["/pilot/access", "/pilot/status"]) {
    assert.equal((await operator.req.post(iam + path, { maxRedirects: 0 })).status(), 404);
  }
  await enroll(operator);
  const adminId = await signIn(operator);
  for (const route of [
    "passkey/set",
    "password",
    "password/set",
    "authenticator/set",
    "mfa/set",
    "otp/email/set",
    "u2f/set",
    "register",
  ]) {
    const setup = await operator.req.get(issuer + "/ui/v2/login/" + route, { maxRedirects: 0 });
    assert.equal(setup.status(), 404, route);
  }
  await hubLogin(operator, false);
  const { target, people: rows } = people("inventory");
  assert.equal(target.issuer, issuer);
  const account = rows.find((p) => p.from === admin.sub);
  assert.ok(account);
  const approval = { target, id: account.id, subject: admin.sub, reviewed: true };
  const { checksum } = people("superadmin", approval);
  people("superadmin", "--apply", checksum, approval);
  await hubLogin(operator);
  const user = {
    email: member.email,
    role: "viewer",
    isActive: true,
    displayName: "Pilot member",
    personId: null,
  };
  const { id } = await write(operator, iam, "users", user, "POST");
  const { id: reviewerId } = await write(
    operator,
    iam,
    "users",
    {
      ...user,
      email: reviewer.email,
      displayName: "Pilot reviewer",
      isActive: false,
      role: "superadmin",
    },
    "POST",
  );
  staff({
    links: [
      { userId: adminId, subject: admin.sub },
      { userId: id, subject: member.sub },
      { userId: reviewerId, subject: reviewer.sub, role: "superadmin" },
    ],
  });
  reserve(reviewer.sub, admin.sub);
  // A new reviewed roster ends all IAM sessions. Verify SSO restores only
  // the approved administrator before the second person enrolls.
  await operator.page.goto(iam + "/oidc/authenticate/?next=/api/v1/me");
  await operator.page.waitForURL(iam + "/api/v1/me");
  assert.equal((await current(operator, iam)).id, adminId);
  await roster(member.sub, true);
  stage = "binding withdrawals";
  await verifyUnlink(unlink.sub);
  stage = "member enrollment";
  const first = await device(member);
  const key = await enroll(first);
  assert.equal(await signIn(first), id);
  await hubLogin(first, false);
  const hubId = people("inventory").people.find((p) => p.from === member.sub).id;
  assert.notEqual(hubId, account.id);
  const setRole = (role) =>
    write(operator, hub, "users/" + hubId + "/access", { subject: member.sub, role, teams: [] });
  await setRole("member");
  assert.equal(await hubLogin(first), hubId);
  stage = "provider logout";
  const memberApps = clients.filter((app) => app !== "backup");
  for (const app of memberApps) await visit(first, app);
  await visit(operator, "backup");
  await endBrowser(member.sub, ["iam", "hub", ...memberApps]);
  await current(first, iam, 401);
  await current(first, hub, 401);
  for (const app of memberApps) await check(first, app, 401);
  await check(operator, "backup", 200);
  await endBrowser(admin.sub, ["iam", "hub", "backup"]);
  await current(operator, iam, 401);
  await current(operator, hub, 401);
  await check(operator, "backup", 401);
  assert.equal(await freshSignIn(operator), adminId);
  assert.equal(await hubLogin(operator), account.id);
  assert.equal(await freshSignIn(first), id);
  assert.equal(await hubLogin(first), hubId);
  const oldGrantDenied = await connectApp(first);
  const setActive = (isActive) => write(operator, iam, "users/" + id, { ...user, isActive });
  const path = "/v2/users/" + member.sub;
  async function sessions() {
    const result = await api("POST", "/v2/sessions/search", {
      queries: [{ userIdQuery: { id: member.sub } }],
    });
    return result.sessions ?? [];
  }
  async function keys() {
    const result = await api("POST", path + "/passkeys/_search", {});
    return (result.result ?? []).map((k) => k.id);
  }
  async function withdrawn() {
    await ready(
      () => sql("iam", "SELECT pending FROM bundled_revocations WHERE subject='" + member.sub + "'") === "f",
    );
    assert.equal((await api("GET", path)).user.state, "USER_STATE_INACTIVE");
    assert.equal((await sessions()).length, 0);
    await current(operator, iam);
    await current(operator, hub);
  }
  await pause("Member signed in to both apps. Next, recover the lost key.");
  stage = "pre-recovery backup";
  await saveEarlier(member.sub);
  await ready(async () => {
    await current(operator, iam);
    await current(first, hub);
    return true;
  });
  stage = "member recovery";
  // Hold back provider logout. Both apps must withdraw independently.
  compose(["stop", "-t", "1", "revoker"]);
  await setActive(false);
  assert.equal(await freshSignIn(operator), adminId);
  assert.deepEqual(await recover(operator, member.sub), { denied: "iam" });
  await current(first, iam, 401);
  await roster(member.sub, false);
  await current(first, hub, 401);
  await oldGrantDenied();
  await first.page.goto(iam + "/oidc/authenticate/?next=/api/v1/me");
  await first.page.waitForURL(iam + "/login?error=denied");
  await current(first, iam, 401);
  await hubLogin(first, false);
  assert.ok((await sessions()).some((s) => s.factors.webAuthN?.userVerified));
  compose(["start", "revoker"]);
  await withdrawn();
  assert.deepEqual(await keys(), [key]);
  const replacement = await device(member);
  // Lose the first handoff after the old key is gone. Opening an IAM
  // account or reusing the same passkey proof must still fail.
  const interrupted = await issue(member.sub, operator);
  const started = await replacement.req.post(issuer + "/enroll/start", {
    headers: { origin: issuer },
    data: { code: interrupted.code },
  });
  assert.equal(started.status(), 200);
  const { ticket } = await started.json();
  assert.deepEqual(await keys(), []);
  assert.deepEqual(await recover(operator, member.sub), { denied: "consumed" });
  assert.deepEqual(await recover(operator, member.sub, true), { denied: "target" });
  sql(
    "iam",
    `DO $$ BEGIN
    UPDATE iam_user SET is_active=true WHERE id=${id};
    SET CONSTRAINTS ALL IMMEDIATE;
    RAISE EXCEPTION 'Premature access';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Recovery not confirmed' THEN RAISE; END IF;
  END $$;`,
  );
  const newKey = await enroll(replacement, operator);
  assert.notEqual(newKey, interrupted.passkeyId);
  const stale = await replacement.req.post(issuer + "/enroll/finish", {
    headers: { origin: issuer },
    data: { ticket },
  });
  assert.equal(stale.status(), 403);
  assert.match(interrupted.passkeyId, /^\d+$/);
  assert.match(key, /^\d+$/);
  assert.equal(
    sql(
      "iam",
      `SELECT original_ids=ARRAY['${key}'] AND EXISTS(SELECT FROM bundled_recovery_attempts WHERE supersedes='${interrupted.passkeyId}') FROM bundled_recoveries`,
    ),
    "t",
  );
  assert.equal(sql("iam", "SELECT count(*) FROM bundled_recovery_attempts"), "2");
  assert.deepEqual(await recover(operator, member.sub, true), { confirmed: newKey });
  console.log(
    "Interrupted handoff required a new passkey assertion. Confirmed the replacement twice safely.",
  );
  assert.deepEqual(await recover(operator, member.sub), { denied: "consumed" });
  assert.equal(sql("iam", "SELECT count(*) FROM bundled_recoveries"), "1");
  console.log("Recovery refused while withdrawal was pending and after the approval was consumed.");
  assert.notEqual(newKey, key);
  await ready(async () => (await keys()).includes(newKey));
  assert.deepEqual(await keys(), [newKey]);
  await setActive(true);
  await roster(member.sub, true);
  await setRole("member");
  assert.equal(await signIn(replacement), id);
  assert.equal(await hubLogin(replacement), hubId);
  await oldGrantDenied();
  const grantDenied = await connectApp(replacement);
  await current(first, iam, 401);
  await current(first, hub, 401);
  await promptRequired(first, true);
  console.log("Recovery preserved both account IDs and did not restore old app sessions.");
  stage = "additional apps";
  for (const app of clients) {
    stage = "sign-in " + app;
    await visit(app === "backup" ? operator : replacement, app);
  }
  const oldAdmin = operator;
  const oldAdminCookies = await savedCookies(operator);
  stage = "protected recovery";
  operator = await protectedRecovery({
    operator,
    adminId,
    reviewer,
    reviewerId,
    member: replacement,
    device,
    enroll,
    pause,
    signIn,
    freshSignIn,
    current,
    hubLogin,
    write,
  });
  await expired(oldAdmin, "backup");
  await visit(operator, "backup");
  await pause("The old browser needs to sign in again. Next, remove member access.");
  stage = "access removal";
  const oldMemberCookies = await savedCookies(replacement);
  compose(["pause", "access", "provider.example.invalid"]);
  try {
    await setActive(false);
    await current(replacement, iam, 401);
    const attempts = () =>
      Number(
        sql("iam", "SELECT attempts FROM bundled_revocations WHERE pending AND subject='" + member.sub + "'"),
      );
    await ready(() => attempts() > 0);
    const before = attempts();
    compose(["restart", "-t", "1", "revoker"]);
    await ready(() => attempts() > before);
    // Only advance the age of Hub's last successful read. No session or
    // grant is changed, and the worker cannot refresh from the paused IAM reader.
    sql(
      "hub",
      "BEGIN; SELECT pg_advisory_xact_lock(hashtext('hub.iam_pilot')); UPDATE settings SET updated_at=clock_timestamp()-interval '15 minutes' WHERE key='iam_pilot_roster'; COMMIT;",
    );
    await current(replacement, hub, 401);
    await grantDenied();
    await current(operator, hub, 401);
    for (const app of clients)
      if (app !== "backup") {
        stage = "outage " + app;
        await expired(replacement, app);
      }
    console.log("Stale IAM check denied browsers, AI calls and refresh during the outage.");
  } finally {
    compose(["unpause", "access", "provider.example.invalid"]);
  }
  await roster(member.sub, false);
  await withdrawn();
  await grantDenied();
  await promptRequired(replacement, false);
  await current(operator, iam);
  await current(operator, hub);
  console.log("Both apps denied the member. Administrator retained access.");
  stage = "coordinated restore";
  await verifyRestore(member.sub, newKey);
  await ready(async () => {
    await current(operator, iam);
    await current(operator, hub);
    return true;
  });
  // Wait on independent readiness endpoints. Never retry a request
  // with an old cookie, even if the first response is unexpected.
  for (const app of clients) {
    const path = app === "event" ? "/healthz" : "/-/readyz";
    await ready(
      async () => (await operator.req.get(origin(app) + path, { maxRedirects: 0 })).status() === 200,
    );
  }
  await check(operator, "backup", 200);
  for (const browser of [oldAdminCookies, oldMemberCookies]) {
    await current(browser, iam, 401);
    await current(browser, hub, 401);
  }
  await grantDenied();
  for (const app of clients) {
    await check(app === "backup" ? oldAdminCookies : oldMemberCookies, app, 401);
  }
  for (const name of ["iam", "hub", ...clients]) {
    assert.equal(
      sql(name, "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = 'pilot_restore')"),
      "t",
      name,
    );
  }
  console.log("Restored apps still refused the withdrawn member and the old administrator device.");
} catch (error) {
  console.error("Pilot failed during", stage, error.name, error.code ?? "");
  console.error(
    error.stack
      ?.split("\n")
      .filter((line) => /^ +at .*\.mjs:\d+:\d+/.test(line))
      .join("\n"),
  );
  process.exitCode = 1;
} finally {
  try {
    await browser?.close();
  } finally {
    destroy();
  }
}
