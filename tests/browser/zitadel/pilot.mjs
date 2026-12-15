import assert from "node:assert/strict";
import { createInterface } from "node:readline/promises";
import { chromium } from "playwright";
import { start, destroy, issue, api, issuer, iam, hub, people, staff, ready } from "./stack.mjs";

const origins = [iam, hub, issuer];
const review = process.argv.includes("--review");
let browser;
// The runner, including the operator token, is disposable. Clean up even
// when interrupted at a review prompt.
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

async function current(device, app, status = 200) {
  const response = await device.req.get(app + "/api/v1/me", { maxRedirects: 0 });
  assert.equal(response.status(), status, app);
  if (status === 200) return response.json();
}
async function enroll(device) {
  const { person, page, req } = device;
  await ready(async () => (await page.goto(issuer + "/enroll"))?.ok());
  await pause("Review the enrollment page before the pilot enters the code.");
  const { code, passkeyId } = await issue(person.sub);
  const rejected = await req.post(issuer + "/enroll/start", { headers: { origin: hub }, data: { code } });
  assert.equal(rejected.status(), 403);
  await page.locator("input").fill(code);
  await page.locator("button").click();
  await page.getByText("Passkey created.", { exact: false }).waitFor();
  assert.ok(page.url() === issuer + "/enroll");
  const replay = await req.post(issuer + "/enroll/start", { headers: { origin: issuer }, data: { code } });
  assert.equal(replay.status(), 403);
  await current(device, iam, 401);
  await current(device, hub, 401);
  console.log("One-time enrollment completed. Both apps still require sign-in.");
  return passkeyId;
}

async function signIn(device) {
  const { page, person } = device;
  const before = device.assertions();
  await page.goto(iam + "/oidc/authenticate/?next=/api/v1/me");
  assert.equal(new URL(page.url()).origin, issuer);
  const input = page.getByTestId("username-text-input");
  await input.waitFor();
  await page.waitForLoadState("networkidle");
  await input.fill(person.loginName);
  await page.getByTestId("submit-button").click();
  await page.waitForURL(iam + "/api/v1/me");
  assert.ok(device.assertions() > before);
  const user = await current(device, iam);
  assert.equal(user.email, person.email);
  console.log("IAM passkey sign-in verified", user.role);
  return user.id;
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
  const { admin, member } = await start();
  stage = "administrator bootstrap";
  const operator = await device(admin);
  await ready(async () => {
    await current(operator, iam, 401);
    await current(operator, hub, 401);
    return true;
  });
  await enroll(operator);
  const adminId = await signIn(operator);
  const setup = await operator.req.get(issuer + "/ui/v2/login/passkey/set", { maxRedirects: 0 });
  assert.equal(setup.status(), 404);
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
  staff({
    links: [
      { userId: adminId, subject: admin.sub },
      { userId: id, subject: member.sub },
    ],
  });
  // A new reviewed roster ends all IAM sessions. Verify SSO restores only
  // the approved administrator before the second person enrolls.
  await operator.page.goto(iam + "/oidc/authenticate/?next=/api/v1/me");
  await operator.page.waitForURL(iam + "/api/v1/me");
  assert.equal((await current(operator, iam)).id, adminId);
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
  async function withdraw(device) {
    // Use real application authorization, including Hub's grant cleanup.
    // Do not assume deactivation at the provider ends local sessions.
    await setActive(false);
    await setRole(null);
    await current(device, iam, 401);
    await current(device, hub, 401);
    await device.page.goto(iam + "/oidc/authenticate/?next=/api/v1/me");
    await device.page.waitForURL(iam + "/login?error=denied");
    await current(device, iam, 401);
    await hubLogin(device, false);
    const open = await sessions();
    assert.ok(open.some((s) => s.factors.webAuthN?.userVerified));
    for (const session of open) {
      assert.equal(session.factors.user.id, member.sub);
      await api("DELETE", "/v2/sessions/" + session.id);
    }
    await ready(async () => (await sessions()).length === 0);
    await current(operator, iam);
    await current(operator, hub);
  }
  await pause("Member signed in to both apps. Next, recover the lost key.");
  stage = "member recovery";
  await withdraw(first);
  assert.deepEqual(await keys(), [key]);
  await api("DELETE", path + "/passkeys/" + key);
  await ready(async () => (await keys()).length === 0);
  console.log("Old sessions ended and last passkey removed.");
  const replacement = await device(member);
  const newKey = await enroll(replacement);
  assert.notEqual(newKey, key);
  await ready(async () => (await keys()).includes(newKey));
  assert.deepEqual(await keys(), [newKey]);
  await setActive(true);
  await setRole("member");
  assert.equal(await signIn(replacement), id);
  assert.equal(await hubLogin(replacement), hubId);
  await current(first, iam, 401);
  await current(first, hub, 401);
  await promptRequired(first, true);
  console.log("Recovery preserved both account IDs and did not restore old app sessions.");
  await pause("The old browser needs to sign in again. Next, remove member access.");
  stage = "access removal";
  await withdraw(replacement);
  await api("POST", path + "/deactivate", {});
  await ready(async () => (await api("GET", path)).user.state === "USER_STATE_INACTIVE");
  await promptRequired(replacement, false);
  await current(operator, iam);
  await current(operator, hub);
  console.log("Both apps denied the member. Administrator retained access.");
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
