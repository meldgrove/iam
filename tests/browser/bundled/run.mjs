import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { setup, exercise, withdrawn, transferHub, transferCrm } from "./clients.mjs";

const origin = (app) => "https://" + app + ".example.invalid";
const iam = origin("iam");
const issuer = origin("login");
const hosts = ["iam", "hub", "event", "helpdesk", "crm", "backup", "login"].map(
  (app) => new URL(origin(app)).host + ":443",
);
const small = Boolean(process.env.BUNDLE_THREE);
const withCrm = process.argv.includes("--transfer-apps");
const withHub = withCrm || process.argv.includes("--transfer-hub");
const transfer = withHub || process.argv.includes("--transfer");
const root = import.meta.dirname + "/../../..";
const run = mkdtempSync(tmpdir() + "/iam-bundle-");
const file = run + "/state/.env";
const compose = (args, body) =>
  execFileSync("docker", ["compose", "--env-file", file, ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "inherit"],
    input: typeof body === "string" ? body : JSON.stringify(body),
  }).trim();
const proxy = createServer();
let browser;

async function start() {
  const stages = withHub ? ["transfer", "hub"] : transfer ? ["transfer"] : ["prepare", "clients"];
  for (const stage of stages)
    execFileSync("python3", ["-B", import.meta.dirname + "/stack.py", run, stage], {
      cwd: root,
      env: { ...process.env, TRANSFER_CRM: withCrm ? "1" : "" },
      stdio: "inherit",
    });
  const port = Number(compose(["port", "tlsproxy", "443"]).split(":").pop());
  // Keep seven HTTPS origins at their real port without public DNS, host file
  // edits, privileged ports or disabling certificate checks in the apps.
  proxy.on("connect", (req, socket, head) => {
    if (!hosts.includes(req.url)) return socket.destroy();
    const target = connect(port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      target.write(head);
      target.pipe(socket);
      socket.pipe(target);
    });
    socket.on("error", () => target.destroy());
    target.on("error", () => socket.destroy());
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  browser = await chromium.launch({
    executablePath: process.env.CHROME || undefined,
    proxy: { server: "http://127.0.0.1:" + proxy.address().port },
  });
}

async function device(person, previousSubject, transport = "internal") {
  const ctx = await browser.newContext({
    ignoreHTTPSErrors: true,
    proxy: { server: "http://127.0.0.1:" + proxy.address().port },
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15500);
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport,
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  if (previousSubject) {
    // The old resident credential can still appear in the device's picker.
    await cdp.send("WebAuthn.addCredential", {
      authenticatorId,
      credential: {
        credentialId: Buffer.from("old-key").toString("base64"),
        isResidentCredential: true,
        rpId: new URL(issuer).hostname,
        userHandle: Buffer.from(previousSubject).toString("base64"),
        privateKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" })
          .privateKey.export({ type: "pkcs8", format: "der" })
          .toString("base64"),
        signCount: 0,
      },
    });
  }
  let assertions = 0;
  cdp.on("WebAuthn.credentialAsserted", () => assertions++);
  return { person, page, req: ctx.request, assertions: () => assertions };
}
async function enroll({ page, req, person }, code, retry = false, label = "") {
  const url = issuer + "/enroll";
  assert.ok((await page.goto(url)).ok());
  const attempt = (origin) => req.post(url + "/start", { headers: { origin }, data: { code } });
  assert.equal((await attempt(iam)).status(), 403);
  if (retry)
    await page.evaluate(() => {
      const create = navigator.credentials.create.bind(navigator.credentials);
      navigator.credentials.create = () => {
        navigator.credentials.create = create;
        throw new globalThis.DOMException("Dismissed", "NotAllowedError");
      };
    });
  await page.getByLabel("Enrollment code").fill(code);
  if (label) await page.getByLabel("Passkey name").fill(label);
  await page.locator("button").click();
  if (retry) {
    await page.getByRole("button", { name: "Try again" }).click();
  }
  await page.getByText(`enter ${person.login} as your username`).waitFor();
  assert.equal(page.url(), url);
  assert.equal((await attempt(issuer)).status(), 403);
  assert.equal((await req.get(iam + "/api/v1/me")).status(), 401);
}
async function signIn(d, allowed = true) {
  const { page, person } = d;
  const before = d.assertions();
  await page.goto(iam + "/oidc/authenticate/?next=/api/v1/me");
  const input = page.getByTestId("username-text-input");
  await input.waitFor();
  await page.waitForLoadState("networkidle");
  await input.fill(person.login);
  await page.getByTestId("submit-button").click();
  if (!allowed) {
    await page.waitForURL(iam + "/login?error=denied");
    assert.ok(d.assertions() > before);
    await api(d, "me", null, 401);
    await api(d, "people", null, 401);
    return;
  }
  await page.waitForURL(iam + "/api/v1/me");
  assert.ok(d.assertions() > before);
  const profile = await (await d.req.get(iam + "/api/v1/me")).json();
  assert.equal(profile.email, person.email);
  assert.equal(profile.bundledIssuer, issuer);
  return profile.id;
}
async function checkRememberedAccount(actor, id) {
  const { page, person } = actor;
  const login = iam + "/login?next=/preferences";
  const remember = page.getByRole("checkbox", { name: "Remember this account on this browser" });
  const saved = page.getByRole("button", { name: "Continue as " + person.login });
  const username = page.getByTestId("username-text-input");
  const signOut = async () => {
    await api(actor, "auth/logout", {});
    await api(actor, "me", null, 401);
  };
  await signOut();
  await page.context().clearCookies({ domain: new URL(issuer).hostname });
  await page.goto(login);
  assert.equal(await remember.isChecked(), false);
  await remember.check();
  await page.getByRole("button", { name: /Sign in with/ }).click();
  await username.waitFor();
  await page.waitForLoadState("networkidle");
  await username.fill(person.login);
  await page.getByTestId("submit-button").click();
  await page.waitForURL(iam + "/preferences");
  await signOut();
  // Simulate a restart with only IAM's persistent account cookie and the USB key.
  const [account] = (await page.context().cookies(iam)).filter((c) => c.name === "__Host-iam_account");
  assert.ok(account?.httpOnly && account.secure && account.expires > Date.now() / 1000);
  await page.context().clearCookies();
  await page.context().addCookies([account]);
  await api(actor, "me", null, 401);
  await page.goto(login);
  await page.getByRole("button", { name: "Use another account" }).click();
  await username.waitFor();
  assert.equal(await username.inputValue(), "");
  await page.goto(login);
  const before = actor.assertions();
  await saved.click();
  await page.waitForURL(iam + "/preferences");
  assert.ok(actor.assertions() > before);
  assert.equal((await api(actor, "me")).id, id);
  const verified = actor.assertions();
  const back = page.waitForResponse(iam + "/preferences");
  await page.getByRole("button", { name: "Verify my passkey" }).click();
  await back;
  await page.waitForURL(iam + "/preferences");
  await page.getByRole("link", { name: "Set up email delivery in Connections" }).waitFor();
  assert.ok(actor.assertions() > verified);
  // IAM access has expired but ZITADEL still has a session. Forgetting
  // and opting in again must let the user choose a different account.
  await page.context().clearCookies({ name: "__Host-iam_session" });
  await page.goto(login);
  await page.getByRole("button", { name: "Forget this account" }).click();
  await remember.check();
  await page.getByRole("button", { name: /Sign in with/ }).click();
  await username.waitFor();
  assert.equal(await username.inputValue(), "");
  await page.goto(login);
  await remember.waitFor();
  assert.equal(await saved.count(), 0);
  await signOut();
  await page.context().clearCookies({ domain: new URL(issuer).hostname });
  assert.equal(await signIn(actor), id);
  console.log("Remembered username, fresh USB assertions, switching and forgetting verified.");
}
async function api(actor, path, data, expected = 200, method = data ? "POST" : "GET") {
  const res = await actor.req.fetch(iam + "/api/v1/" + path, { method, headers: { origin: iam }, data });
  assert.equal(res.status(), expected, path + " " + (data?.action ?? method));
  if (expected < 300) return res.json();
}
async function checkAccountSecurity(operator, member) {
  const { page, person } = member;
  assert.equal((await api(member, "me/security")).delivery, "unconfigured");
  await api(member, "me/email/send", {}, 409);
  compose(["up", "-d", "--wait", "mailpit"]);
  const mail = "http://" + compose(["port", "mailpit", "8025"]) + "/api/v1/";
  await api(
    operator,
    "connections",
    {
      name: "Test email",
      adapter: "smtp",
      enabled: true,
      settings: { host: "mailpit", port: 1025, security: "none", from_address: "iam@example.invalid" },
      secrets: {},
    },
    201,
  );
  await page.reload();
  await page.getByText("Unverified", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Forget this account" }).click();
  await page.getByRole("button", { name: "Remember this account" }).click();
  await page.getByRole("button", { name: "Forget this account" }).waitFor();
  assert.equal((await api(member, "auth-config")).rememberedLogin, person.login);
  const sending = page.waitForResponse(iam + "/api/v1/me/email/send");
  await page.getByRole("button", { name: "Send verification code" }).click();
  const response = await sending;
  assert.equal(response.status(), 200);
  assert.deepEqual(Object.keys(await response.json()), ["sent"]);
  const { messages } = await (await fetch(mail + "messages")).json();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].To[0].Address, person.email);
  const { Text } = await (await fetch(mail + "message/" + messages[0].ID)).json();
  const code = Text.split(/\r?\n\r?\n/)[1]?.trim();
  assert.ok(code);
  const submit = async (value, status) => {
    await page.getByLabel("Email verification code").fill(value);
    const result = page.waitForResponse(iam + "/api/v1/me/email/verify");
    await page.getByRole("button", { name: "Verify email" }).click();
    assert.equal((await result).status(), status);
  };
  await submit("incorrect", 422);
  await page.getByText(/incorrect or expired/).waitFor();
  await submit(code, 200);
  await page.getByText("Verified", { exact: true }).waitFor();
  await page.reload();
  await page.getByText("Verified", { exact: true }).waitFor();
  await api(member, "me/email/verify", { code }, 409);
  assert.equal((await api(operator, "me/security")).verified, false);
  await api(member, "me", null, 401);
  console.log("My access verified its own email through SMTP and kept personal access.");
}

async function addSpare(owner, label) {
  const { page } = owner;
  const issued = page.waitForResponse(
    (r) => r.url() === iam + "/api/v1/me/passkeys" && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Add a passkey" }).click();
  assert.equal((await issued).status(), 200);
  const code = await page.getByLabel("Enrollment code", { exact: true }).inputValue();
  const spare = await device(owner.person, undefined, "usb");
  await enroll(spare, code, false, label);
  await page.getByRole("button", { name: "Dismiss code" }).click();
  return spare;
}
async function createCredential(person, options) {
  const { page } = await device(person);
  await page.goto(issuer + "/enroll");
  return page.evaluate(async (options) => {
    const publicKey = globalThis.PublicKeyCredential.parseCreationOptionsFromJSON(options);
    return (await navigator.credentials.create({ publicKey })).toJSON();
  }, options);
}
async function emergency(operator, admin, adminId) {
  const email = "reserve@example.invalid";
  const { id } = await api(
    operator,
    "users",
    { email, displayName: "Reserve", role: "superadmin", isActive: true, personId: null },
    201,
  );
  const reservePath = "admin/bundled/" + id;
  const { code } = await api(operator, reservePath, { action: "enroll" });
  const [{ login, subject }] = await api(operator, reservePath);
  const reserve = await device({ login, sub: subject, email });
  await enroll(reserve, code);
  const keys = [1, 2].map((n) => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(
      run + "/state/custodians/" + n + ".pem",
      publicKey.export({ format: "pem", type: "spki" }),
      { mode: 0o600, flag: "wx" },
    );
    return privateKey;
  });
  const custody = (action, body) =>
    compose(
      [
        "run",
        "--rm",
        "-T",
        "--no-deps",
        "identity-setup",
        "node",
        "bundled/custody.mjs",
        action,
        subject,
        ...(action === "arm" ? [admin.sub] : []),
      ],
      body,
    );
  assert.throws(() => custody("arm"));
  await api(operator, reservePath, { action: "iam", allow: true, role: "superadmin" });
  custody("arm");
  const request = custody("request") + "\n";
  const signatures = keys.map((key) => sign(null, Buffer.from(request), key).toString("base64") + "\n");
  assert.throws(() => custody("open", request + signatures[0] + signatures[0]));
  custody("open", request + signatures.join(""));
  assert.throws(() => custody("open", request + signatures.join("")));
  await api(operator, "me", null, 401);
  await delay(1100);
  await signIn(reserve);
  await api(reserve, "me/passkeys", {}, 403);
  await api(reserve, "me/security", null, 403);
  await api(reserve, "me/email/send", {}, 403);
  await api(reserve, "users", null, 403);
  await api(reserve, "users/options");
  const path = "admin/bundled/" + adminId;
  await api(reserve, path, { action: "access", app: "hub", groups: [] }, 403);
  for (let i = 0; i < 30 && (await api(reserve, path))[0].pending; i++) await delay(1000);
  await reserve.page.goto(iam + "/admin/users/" + adminId);
  await reserve.page.getByRole("button", { name: "Replace lost passkeys" }).waitFor();
  const replacement = await device(admin);
  const next = await api(reserve, path, { action: "recover" });
  await enroll(replacement, next.code);
  await api(reserve, path, { action: "confirm" });
  custody("close");
  await api(reserve, "me", null, 401);
  assert.equal(await signIn(replacement), adminId);
  console.log("Emergency recovery with two signatures, restricted session and retirement verified.");
  return replacement;
}
const sql = (query) =>
  compose(
    ["exec", "-T", "postgres", "psql", "-XqAt", "-U", "iam", "-d", "iam", "-v", "ON_ERROR_STOP=1"],
    query,
  );

const setupAction = (action) =>
  JSON.parse(
    compose(["run", "--rm", "-T", "--no-deps", "identity-setup", "node", "bundled/setup.mjs", action]),
  );

// Reproduce a pre-upgrade account so the USB credential is created under
// the old name and has to keep working after the upgrade.
function legacyAdmin() {
  const subject = sql("SELECT subject FROM bundled_accounts");
  assert.match(subject, /^\d+$/);
  const login = "member-" + "a".repeat(24);
  compose(
    ["run", "--rm", "-T", "--no-deps", "identity-setup", "node", "--input-type=module", "-"],
    `import { readFileSync } from "node:fs";
     import { provider } from "./bundled/provider.mjs";
     const api = provider(process.env.ISSUER, readFileSync("/state/recovery.pat", "utf8").trim());
     await api("PATCH", "/v2/users/${subject}", { username: "${login}", human: {} });`,
  );
  sql(`UPDATE bundled_accounts SET login='${login}' WHERE subject='${subject}'`);
}

async function checkSignOut(actor, other) {
  const { page, person } = actor;
  const active = () =>
    Number(
      compose([
        "exec",
        "-T",
        "identity-db",
        "psql",
        "-XqAt",
        "-U",
        "postgres",
        "-c",
        "SELECT count(*) FROM projections.sessions8 WHERE state=1 AND expiration>now() AND webauthn_user_verified",
      ]),
    );
  const baseline = active();
  const assertions = actor.assertions();
  await page.goto(iam + "/oidc/authenticate/?reauth=1&next=/preferences");
  const input = page.getByTestId("username-text-input");
  await input.waitFor();
  await page.waitForLoadState("networkidle");
  await input.fill(person.login);
  await page.getByTestId("submit-button").click();
  await page.waitForURL(iam + "/preferences");
  assert.ok(actor.assertions() > assertions);
  assert.equal(active(), baseline + 1);

  // The IAM access cookie expires before the provider's 12-hour window.
  const forgetAccess = () => page.context().clearCookies({ name: "__Host-iam_session" });
  await forgetAccess();
  await api(actor, "me", null, 401);
  const verified = actor.assertions();
  await page.goto(iam + "/oidc/authenticate/?next=/preferences");
  await page.waitForURL(iam + "/preferences");
  assert.equal(actor.assertions(), verified);

  const logout = iam + "/api/v1/auth/logout";
  const click = async () => {
    await page.getByRole("button", { name: person.displayName, exact: true }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
  };
  await page.route(logout, (route) => route.abort(), { times: 1 });
  await click();
  await page.getByText("Could not confirm sign-out. Try signing out again.").waitFor();
  await api(actor, "me");
  compose(["stop", "edge"]);
  const retry = page.getByRole("button", { name: "Retry sign-out" });
  const failed = page.waitForResponse(logout);
  await retry.click();
  assert.equal((await failed).status(), 503);
  await forgetAccess();
  await api(actor, "me", null, 401);
  compose(["start", "edge"]);
  for (let i = 0; i < 30; i++) {
    if ((await actor.req.get(issuer + "/.well-known/openid-configuration")).ok()) break;
    await delay(250);
  }
  await retry.click();
  await page.waitForURL(iam + "/login/");
  assert.equal(active(), baseline - 1);
  await api(other, "me");
  console.log("Sign-out retried after interruption, closed both sessions and preserved a second browser.");
}

async function testMyAccess(operator) {
  const email = "colleague@example.invalid";
  const { id: personId } = await api(
    operator,
    "people",
    {
      firstName: "Casey",
      lastName: "Lee",
      workEmail: email,
      personalEmail: "",
      username: "casey",
      jobTitle: "",
      personType: "employee",
      teamIds: [],
      notes: "",
    },
    201,
  );
  sql(`UPDATE iam_person SET status='active' WHERE id=${personId}`);
  const { id } = await api(
    operator,
    "users",
    { email, personId, displayName: "Casey", role: "viewer", isActive: true },
    201,
  );
  const path = "admin/bundled/" + id;
  const { code } = await api(operator, path, { action: "enroll" });
  const [{ login, subject }] = await api(operator, path);
  const member = await device({ login, sub: subject, email });
  await enroll(member, code);
  const app = "hub";
  const hub = Object.fromEntries(
    readFileSync(run + "/state/clients/hub.env", "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
  const status = async () => {
    const result = await member.req.post(iam + "/api/v1/bundled/status", {
      headers: { authorization: "Bearer " + hub.IAM_ZITADEL_TOKEN },
      data: { issuer, client_id: hub.OIDC_CLIENT_ID, sub: subject },
    });
    assert.equal(result.status(), 200);
    return result.json();
  };
  await api(operator, path, { action: "access", app, groups: [] });
  assert.equal((await status()).active, true);
  await api(operator, "access-groups", {
    group: {
      name: "Research",
      description: "Research team",
      requestable: true,
      teams: [],
      profiles: [],
      members: [],
      accounts: [],
      apps: [{ app, groups: [] }],
    },
  });
  const admin = operator.page;
  await admin.goto(iam + "/applications");
  await admin.getByRole("button", { name: "Review migration" }).click();
  await admin.getByText(/Individual approval/).waitFor();
  assert.equal((await status()).active, true);
  await admin.getByRole("button", { name: "Confirm and apply" }).click();
  await admin.getByText("Managed by access groups").waitFor();
  assert.equal((await status()).active, false);
  await api(operator, path, { action: "access", app, groups: [] }, 409);
  const { page } = member;
  await page.goto(iam + "/login");
  await page.getByText("My access", { exact: true }).click();
  const input = page.getByTestId("username-text-input");
  await input.waitFor();
  await page.waitForLoadState("networkidle");
  await input.fill(login);
  await page.getByTestId("submit-button").click();
  await page.waitForURL(iam + "/my-access");
  await api(member, "me", null, 401);
  await api(member, "people", null, 401);
  for (let count = 1; count < 10; count++) {
    const spare = await addSpare(member, "Spare " + count);
    await spare.page.context().close();
  }
  await api(member, "me/passkeys", {}, 409);
  const last = page.getByRole("listitem").filter({ hasText: "Spare 9" });
  await last.getByRole("button", { name: "Remove", exact: true }).click();
  await last.getByRole("button", { name: "Verify and remove" }).click();
  await last.waitFor({ state: "detached" });
  assert.equal((await api(member, "me/passkeys")).length, 9);
  console.log("A member without staff access reached the ten-key limit and removed a spare.");
  await page.getByLabel("Why do you need access?").fill("Join research");
  await page.getByRole("button", { name: "Request", exact: true }).click();
  await page.getByText("Waiting for review").waitFor();
  await admin.goto(iam + "/access-requests");
  await admin.getByText("Join research").waitFor();
  await admin.getByRole("button", { name: "Approve", exact: true }).click();
  await admin.getByText("No open requests.").waitFor();
  assert.equal((await status()).active, true);
  await page.reload();
  await page.getByText("Sign in · hub").waitFor();
  await api(member, "people", null, 401);
  await api(operator, "people/" + personId + "/start/offboarding", { reason: "End assignment" });
  assert.equal((await status()).active, false);
  await api(member, "my-access", null, 401);
  console.log("ZITADEL personal session, migration, group approval and offboarding verified.");
}

async function managePasskeys(owner, other) {
  const { page } = owner;
  const list = () => api(owner, "me/passkeys");
  const path = "me/passkeys/manage";
  const [original] = await list();
  assert.equal(original.canRemove, false);
  assert.equal(original.label, "Security key");
  assert.ok(Date.parse(original.lastUsedAt) >= Date.parse(original.createdAt));
  await api(owner, path, { action: "challenge", key: original.key }, 409);
  await api(other, path, { action: "rename", key: original.key, label: "Wrong owner" }, 409);
  await page.goto(iam + "/preferences");
  const spare = await addSpare(owner, "Travel key");
  const [first, second] = await list();
  assert.equal(first.key, original.key);
  assert.equal(second.label, "Travel key");
  assert.equal(second.lastUsedAt, null);
  assert.ok(first.canRemove && second.canRemove);
  await signIn(spare);
  const [unchanged, used] = await list();
  assert.equal(unchanged.lastUsedAt, first.lastUsedAt);
  assert.ok(Date.parse(used.lastUsedAt) >= Date.parse(second.createdAt));

  // Two keys on one account. A test proves possession once in the requesting
  // session, cannot remove a key, and does not change sign-in history.
  await page.bringToFront();
  await page.goto(issuer + "/enroll");
  const test = await api(owner, path, { action: "testChallenge" });
  assert.equal(test.allowCredentials.length, 2);
  const proof = await page.evaluate(async (options) => {
    const publicKey = globalThis.PublicKeyCredential.parseRequestOptionsFromJSON(options);
    return (await navigator.credentials.get({ publicKey })).toJSON();
  }, test);
  await api(owner, path, { action: "challenge", key: second.key });
  await api(owner, path, { action: "remove", key: second.key, assertion: proof }, 409);
  const check = { action: "test", assertion: proof };
  await api(spare, path, check, 409);
  assert.deepEqual(await api(owner, path, check), { key: first.key });
  await api(owner, path, check, 409);
  // A modified browser presents the very key being removed.
  const { allowCredentials } = await api(owner, path, { action: "challenge", key: second.key });
  const options = await api(owner, path, { action: "challenge", key: original.key });
  await page.bringToFront();
  await page.goto(issuer + "/enroll");
  const assertion = await page.evaluate(
    async (options) => {
      const publicKey = globalThis.PublicKeyCredential.parseRequestOptionsFromJSON(options);
      return (await navigator.credentials.get({ publicKey })).toJSON();
    },
    { ...options, allowCredentials },
  );
  assert.notEqual(assertion.id, options.allowCredentials[0].id);
  await api(owner, path, { action: "remove", key: original.key, assertion }, 409);
  // Claiming a different ID cannot turn that signature into valid proof.
  const next = await api(owner, path, { action: "challenge", key: original.key });
  const forged = next.allowCredentials[0].id;
  await api(
    owner,
    path,
    { action: "remove", key: original.key, assertion: { ...assertion, id: forged, rawId: forged } },
    409,
  );
  // Simulate an existing key from before IAM recorded verification data.
  sql("DELETE FROM bundled_passkeys WHERE label='Travel key'");
  await api(owner, path, { action: "challenge", key: original.key }, 409);
  await spare.page.bringToFront();
  await spare.page.goto(iam + "/preferences");
  await spare.page.getByRole("button", { name: "Test passkey" }).click();
  const match = spare.page.getByRole("listitem").filter({ hasText: "Passkey verified" });
  await match.getByText("Passkey · " + second.key.slice(0, 6), { exact: true }).waitFor();
  assert.equal((await list())[1].lastUsedAt, used.lastUsedAt);
  await page.bringToFront();
  await page.goto(iam + "/preferences");
  const row = page.getByRole("listitem").filter({ hasText: second.key.slice(0, 6) });
  await row.getByRole("button", { name: "Rename" }).click();
  await row.getByLabel("Passkey name").fill("Spare USB key");
  await row.getByRole("button", { name: "Save" }).click();
  await row.getByText("Spare USB key").waitFor();
  await page.reload();
  await row.getByText("Spare USB key").waitFor();
  await row.getByRole("button", { name: "Remove", exact: true }).click();
  const before = owner.assertions();
  await row.getByRole("button", { name: "Verify and remove" }).click();
  await row.waitFor({ state: "detached" });
  assert.ok(owner.assertions() > before);
  assert.deepEqual(await list(), [original]);
  await api(owner, path, { action: "challenge", key: original.key }, 409);
  assert.equal(
    sql(
      "SELECT count(*) FROM iam_auditevent WHERE action IN ('bundled.passkey_renamed','bundled.passkey_removed')",
    ),
    "2",
  );
  await spare.page.context().close();
  console.log("Passkey labels, different-key proof, legacy removal and last-key protection verified.");
}

async function testTransfer(operator, adminId) {
  assert.equal(adminId, 42);
  assert.equal(sql("SELECT display_name FROM iam_user WHERE id=42"), "Original");
  assert.equal(sql("SELECT actor_id FROM iam_auditevent WHERE action='source.test'"), "42");
  assert.equal(sql("SELECT count(*) FROM switcher_pairs"), "0");
  assert.equal(sql("SELECT count(*) FROM iam_staff_revision WHERE NOT active AND policy ? 'native'"), "1");
  for (const table of ["native_credential", "native_identity", "native_binding"])
    assert.equal(sql("SELECT count(*) FROM " + table), "0");
  assert.equal(sql("SELECT count(*) FROM native_artifact WHERE model <> 'BundledLogout'"), "0");
  assert.equal(sql("SELECT count(*) FROM iam_session WHERE id='old'"), "0");
  assert.equal(
    sql("SELECT string_agg(app,',' ORDER BY app) FROM bundled_clients"),
    withCrm ? "crm,hub" : "hub",
  );
  assert.equal(sql("SELECT count(*) FROM bundled_accounts"), "1");
  assert.equal(sql("SELECT count(*) FROM iam_connection WHERE secret_data<>''"), "1");
  assert.equal(compose(["exec", "-T", "web", "printenv", "READ_ONLY"]), "1");
  assert.ok(!compose(["ps", "--services", "--status", "running"]).split("\n").includes("worker"));
  const email = "backup@example.invalid";
  const backupId = Number(sql("SELECT id FROM iam_user WHERE oidc_subject IS NULL AND role='superadmin'"));
  assert.ok(backupId > 0 && backupId !== adminId);
  const path = "admin/bundled/" + backupId;
  const { code } = await api(operator, path, { action: "enroll" });
  const [{ login, subject }] = await api(operator, path);
  const backup = await device({ login, sub: subject, email }, undefined, "usb");
  await enroll(backup, code);
  assert.equal(sql("SELECT count(*) FROM bundled_accounts WHERE iam_access"), "1");
  await api(operator, path, { action: "iam", allow: true, role: "superadmin" });
  assert.equal(await signIn(backup), backupId);
  await api(backup, "users");
  console.log(
    "Restored IAM ID, retired sessions, held worker and independent backup administrator verified.",
  );
  await managePasskeys(backup, operator);
  if (!withHub) await testMyAccess(operator);
  if (withHub) {
    const approve = (id) =>
      api(operator, "admin/bundled/" + id, { action: "access", app: "hub", groups: [] });
    await approve(adminId);
    await transferHub({ compose, origin, operator, backup, approveBackup: () => approve(backupId) });
    if (withCrm) {
      await api(operator, "admin/bundled/" + adminId, { action: "access", app: "crm", groups: [] });
      await transferCrm({ compose, origin, operator });
    }
  }
}

async function test() {
  sql("CREATE TABLE iam_migration_probe (id bigserial); CREATE TABLE bundled_probe(id bigserial);");
  compose(["run", "--rm", "--no-deps", "-T", "migrate"]);
  const privileges = sql(
    `
    SELECT has_table_privilege(rolname,'iam_migration_probe','INSERT')
      AND has_sequence_privilege(rolname,'iam_migration_probe_id_seq','USAGE')
      AND NOT has_table_privilege(rolname,'bundled_probe','SELECT')
      AND NOT has_sequence_privilege(rolname,'bundled_probe_id_seq','USAGE')
      AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb
      AND NOT has_schema_privilege(rolname,'public','CREATE')
      AND NOT has_table_privilege(rolname,'bundled_codes','SELECT')
      AND NOT has_table_privilege(rolname,'bundled_passkeys','SELECT')
      AND NOT has_table_privilege(rolname,'bundled_removals','UPDATE')
      AND NOT has_table_privilege(rolname,'bundled_recoveries','UPDATE')
      AND NOT has_table_privilege(rolname,'bundled_revocations','UPDATE')
      AND NOT has_table_privilege(rolname,'bundled_reserve','UPDATE')
      FROM pg_roles WHERE rolname='bundled_runtime';
  `,
  );
  assert.equal(privileges, "t");
  sql("DROP TABLE iam_migration_probe, bundled_probe;");
  console.log("Migration granted only the new IAM table and sequence.");
  const email = "admin@example.invalid";
  assert.equal(sql("SELECT login FROM bundled_accounts"), email);
  const upgrade = !transfer && !small;
  if (upgrade) legacyAdmin();
  const { subject, login, code } = setupAction("first");
  const admin = { sub: subject, email, login };
  const previous = withCrm
    ? sql("SELECT links->0->>'subject' FROM iam_staff_revision WHERE NOT active AND policy ? 'native'")
    : undefined;
  const operator = await device(admin, previous, upgrade ? "usb" : "internal");
  if (withCrm) {
    assert.ok(previous && previous !== subject);
    assert.equal(
      sql("SELECT policy->>'issuer' FROM iam_staff_revision WHERE NOT active AND policy ? 'native'"),
      issuer,
    );
    assert.equal(
      sql("SELECT details->>'retainNativeIssuer' FROM iam_auditevent WHERE action='bundled.transfer'"),
      "true",
    );
    const discovery = await (await operator.req.get(issuer + "/.well-known/openid-configuration")).json();
    assert.equal(discovery.issuer, issuer);
    assert.notEqual(discovery.authorization_endpoint, issuer + "/auth");
    for (const retired of ["/auth", "/jwks", "/add"]) {
      assert.equal((await operator.req.get(issuer + retired)).status(), 404);
    }
    console.log("Login origin retained, old native endpoints retired.");
  }
  if (upgrade) assert.deepEqual(setupAction("email-logins"), { changed: 0, skipped: 1 });
  await enroll(operator, code);
  const adminId = await signIn(operator);
  console.log("First passkey and signed IAM session verified.");
  assert.throws(() => setupAction("first"));
  if (upgrade) {
    assert.deepEqual(setupAction("email-logins"), { changed: 1, skipped: 0 });
    assert.deepEqual(setupAction("email-logins"), { changed: 0, skipped: 0 });
    assert.equal(sql("SELECT count(*) FROM iam_auditevent WHERE action='bundled.email_login'"), "1");
    assert.equal(sql("SELECT login FROM bundled_accounts"), email);
    await api(operator, "me", null, 401);
    await operator.page.context().clearCookies();
    admin.login = email;
    assert.equal(await signIn(operator), adminId);
    console.log("Same USB key and IAM account verified after switching to email as username.");
    await checkRememberedAccount(operator, adminId);
  }
  if (transfer) return testTransfer(operator, adminId);
  const details = {
    email: "member@example.invalid",
    displayName: "Member",
    role: "viewer",
    isActive: true,
    personId: null,
  };
  await operator.page.goto(iam + "/admin/users/new");
  await operator.page.locator("#email").fill(details.email);
  await operator.page.locator("#display-name").fill(details.displayName);
  await operator.page.locator('form button[type="submit"]').first().click();
  await operator.page.waitForURL(/\/admin\/users\/\d+$/);
  const id = Number(operator.page.url().split("/").pop());
  await operator.page.getByRole("button", { name: "Issue first enrollment code" }).waitFor();
  const path = "admin/bundled/" + id;
  // Interrupt initial enrollment before the credential service can save a code.
  sql(`CREATE FUNCTION refuse_code() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'Interrupted challenge'; END $$;
    CREATE TRIGGER refuse_code BEFORE INSERT ON bundled_codes FOR EACH ROW EXECUTE FUNCTION refuse_code();`);
  await api(operator, path, { action: "enroll" }, 409);
  sql("DROP TRIGGER refuse_code ON bundled_codes; DROP FUNCTION refuse_code();");
  const provisioned = sql("SELECT subject FROM bundled_provisions");
  assert.match(provisioned, /^\d+$/);
  assert.equal(sql("SELECT count(*) FROM bundled_codes"), "0");
  // Lose the IAM commit after successful provisioning. Retry must use the
  // same provider identity and never release the unbound challenge.
  sql(`CREATE FUNCTION refuse_link() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'Interrupted link'; END $$;
    CREATE TRIGGER refuse_link BEFORE INSERT ON bundled_accounts FOR EACH ROW EXECUTE FUNCTION refuse_link();`);
  await api(operator, path, { action: "enroll" }, 500);
  sql("DROP TRIGGER refuse_link ON bundled_accounts; DROP FUNCTION refuse_link();");
  const pending = sql("SELECT subject FROM bundled_provisions");
  assert.equal(pending, provisioned);
  await api(operator, path, { action: "enroll" }, 409);
  sql(
    "UPDATE bundled_codes SET expires=clock_timestamp() WHERE subject IN (SELECT subject FROM bundled_provisions)",
  );
  await operator.page.goto(iam + "/admin/users/" + id);
  await operator.page.getByRole("button", { name: "Issue first enrollment code" }).click();
  const secret = operator.page.getByLabel("Enrollment code", { exact: true });
  await secret.waitFor();
  const old = await secret.inputValue();
  const [account] = await api(operator, path);
  assert.equal(account.subject, pending);
  assert.equal(account.login, details.email);
  assert.equal(sql("SELECT count(*) FROM bundled_provisions"), "0");
  const member = {
    email: details.email,
    displayName: details.displayName,
    sub: account.subject,
    login: account.login,
  };
  assert.match(member.sub, /^\d+$/);
  const person = await device(member);
  const started = await person.req.post(issuer + "/enroll/start", {
    headers: { origin: issuer },
    data: { code: old },
  });
  assert.equal(started.status(), 200);
  const { ticket, options } = await started.json();
  const credential = await createCredential(member, options);
  const issued = await api(operator, path, { action: "enroll" });
  const stale = await person.req.post(issuer + "/enroll/finish", {
    headers: { origin: issuer },
    data: { ticket, credential },
  });
  assert.equal(stale.status(), 403);
  await enroll(person, issued.code);
  await signIn(person, false);
  await api(person, "me/passkeys", {}, 401);
  await person.page.getByRole("checkbox", { name: "Remember this account on this browser" }).check();
  await person.page.getByRole("button", { name: "My access" }).click();
  await person.page.waitForURL(iam + "/my-access");
  await person.page.getByRole("heading", { name: "My access", exact: true }).waitFor();
  await api(person, "auth/logout", {});
  await person.page.goto(iam + "/login");
  await person.page.getByRole("button", { name: "Continue as " + member.login }).click();
  await person.page.waitForURL(iam + "/my-access");
  await person.page.getByRole("heading", { name: "My access", exact: true }).waitFor();
  const assertions = person.assertions();
  await person.page.context().clearCookies({ name: "__Host-iam_session" });
  await person.page.goto(iam + "/my-access");
  await person.page.getByRole("heading", { name: "My access", exact: true }).waitFor();
  assert.equal(person.assertions(), assertions);
  await api(person, "me", null, 401);
  assert.equal((await api(person, "my-access")).passkeysOnly, true);
  await api(person, "my-access", { cancel: 1 }, 403);
  await api(person, "me/passkeys", { subject: admin.sub }, 422);
  await checkAccountSecurity(operator, person);
  const second = await addSpare(person);
  await api(person, "people", null, 401);
  await api(operator, path, { action: "enroll" }, 409);
  console.log("Enrollment, reissue and administrator authorization verified.");
  const groups = small
    ? { hub: [], crm: ["crm-staff"] }
    : {
        crm: ["crm-staff"],
        event: ["event-organizers"],
        helpdesk: ["helpdesk-requesters"],
        hub: [],
        backup: [],
      };
  assert.deepEqual(
    (await api(operator, path)).map((row) => row.app),
    Object.keys(groups).sort(),
  );
  if (small) {
    await api(operator, path, { action: "access", app: "event", groups: [] }, 409);
    await operator.page.reload();
    await operator.page.getByText("App approvals").waitFor();
    assert.equal(await operator.page.getByLabel("event groups").count(), 0);
    await operator.page.getByLabel("crm groups").fill("crm-staff");
    const approval = operator.page.waitForResponse(
      (r) => r.url() === iam + "/api/v1/" + path && r.request().method() === "POST",
    );
    await operator.page
      .getByLabel("crm groups")
      .locator("..")
      .getByRole("button", { name: "Approve" })
      .click();
    assert.equal((await approval).status(), 200);
  }
  for (const [app, list] of Object.entries(groups)) {
    if (!small || app !== "crm") await api(operator, path, { action: "access", app, groups: list });
    if (app !== "event")
      await api(operator, "admin/bundled/" + adminId, { action: "access", app, groups: [] });
  }
  const services = { compose, origin, admin, member, operator, device: person, small };
  await setup(services);
  await exercise(services);
  await api(person, "people", null, 401);
  await api(operator, path, { action: "iam", allow: true, role: "admin" }, 409);
  await operator.page.goto(iam + "/admin/users/" + id);
  await operator.page.getByRole("button", { name: "Approve IAM as Viewer" }).click();
  await operator.page.getByRole("button", { name: "Withdraw IAM access" }).waitFor();
  async function iamSso(device) {
    const before = device.assertions();
    await device.page.goto(iam + "/oidc/authenticate/?next=/api/v1/me");
    await device.page.waitForURL(iam + "/api/v1/me");
    assert.equal((await api(device, "me")).id, id);
    assert.equal(device.assertions(), before);
  }
  await iamSso(person);
  await api(person, "people");
  await person.page.goto(iam + "/preferences");
  const third = await addSpare(person);
  await person.page.context().clearCookies({ domain: new URL(issuer).hostname });
  for (const key of [person, second, third]) assert.equal(await signIn(key), id);
  assert.equal(
    sql(`SELECT count(*) FROM iam_auditevent WHERE action='bundled.add_passkey' AND actor_id=${id}`),
    "2",
  );
  const unfinished = await api(third, "me/passkeys", {});
  const pendingKey = await third.req.post(issuer + "/enroll/start", {
    headers: { origin: issuer },
    data: { code: unfinished.code },
  });
  assert.equal(pendingKey.status(), 200);
  const pendingSetup = await pendingKey.json();
  const spareCredential = await createCredential(member, pendingSetup.options);
  const { redirect } = await api(third, "auth/logout", {});
  assert.equal(
    (
      await third.req.post(issuer + "/enroll/finish", {
        headers: { origin: issuer },
        data: { ticket: pendingSetup.ticket, credential: spareCredential },
      })
    ).status(),
    403,
  );
  console.log(
    "Three separate passkeys signed in to one account. Sign-out invalidated an unfinished addition.",
  );
  // A remembered account can skip typing the
  // email, but still needs a fresh assertion on this USB key.
  await third.page.goto(redirect);
  await third.page.waitForURL(iam + "/login/");
  const before = third.assertions();
  await third.page.goto(iam + "/oidc/authenticate/?next=/api/v1/me");
  await third.page.getByText(member.email, { exact: true }).click();
  await third.page.waitForURL(iam + "/api/v1/me");
  assert.ok(third.assertions() > before);
  assert.equal((await api(third, "me")).id, id);
  console.log("The remembered account signed in with the USB key without retyping the email.");
  if (small) {
    await checkSignOut(third, person);
    await third.page.goto(iam + "/oidc/authenticate/?next=/api/v1/me");
    await third.page.getByText(member.email, { exact: true }).click();
    await third.page.waitForURL(iam + "/api/v1/me");
  }
  await api(person, path, { action: "recover" }, 403);
  await api(operator, path, { action: "iam", allow: false, role: "viewer" });
  await api(person, "people", null, 401);
  await api(operator, path, { action: "iam", allow: true, role: "viewer" });
  await iamSso(person);
  console.log(
    "Approved apps worked without IAM read access. Explicit approval, withdrawal and SSO verified.",
  );
  for (const app of Object.keys(groups))
    assert.equal((await person.req.post(origin(app) + "/api/auth/backchannel-logout")).status(), 503);
  await api(operator, "users/" + id, { ...details, isActive: false }, 200, "PUT");
  await api(person, "me", null, 401);
  await withdrawn(services);
  console.log("Withdrawal verified including Hub OAuth.");
  for (let i = 0; i < 30 && (await api(operator, path))[0].pending; i++) await delay(1000);
  assert.equal((await api(operator, path))[0].pending, false);
  await operator.page.goto(iam + "/admin/users/" + id);
  const revoked = operator.page.waitForResponse(
    (r) => r.url() === iam + "/api/v1/" + path && r.request().method() === "POST",
  );
  await operator.page.getByRole("button", { name: "Withdraw IAM access" }).click();
  assert.equal((await revoked).status(), 200);
  await api(operator, path, { action: "iam", allow: true, role: "viewer" }, 409);
  const abandoned = await api(operator, path, { action: "recover" });
  assert.equal(sql("SELECT cardinality(original_ids) FROM bundled_recoveries"), "3");
  const [{ recovery }] = await api(operator, path);
  assert.ok(recovery);
  await api(operator, path, { action: "cancel", revision: "999" }, 409);
  await operator.page.goto(iam + "/admin/users/" + id);
  operator.page.once("dialog", (dialog) => dialog.accept());
  const cancelled = operator.page.waitForResponse(
    (r) => r.url() === iam + "/api/v1/" + path && r.request().method() === "POST",
  );
  await operator.page.getByRole("button", { name: "Cancel recovery" }).click();
  assert.equal((await cancelled).status(), 200);
  assert.equal(
    (
      await operator.req.post(issuer + "/enroll/start", {
        headers: { origin: issuer },
        data: { code: abandoned.code },
      })
    ).status(),
    403,
  );
  for (let i = 0; i < 30 && (await api(operator, path))[0].pending; i++) await delay(1000);
  assert.equal((await api(operator, path))[0].pending, false);
  assert.equal(sql("SELECT count(*) FROM bundled_open_recoveries"), "0");
  assert.equal(sql("SELECT count(*) FROM bundled_recoveries WHERE confirmed_at IS NULL"), "1");
  await api(operator, path, { action: "cancel", revision: recovery }, 409);
  await api(operator, path, { action: "confirm" }, 409);
  await api(operator, path, { action: "recover" }, 409);
  await operator.page.context().clearCookies({ domain: new URL(issuer).hostname });
  assert.equal(await signIn(operator), adminId);
  console.log("Cancelled recovery blocked replay and drained the withdrawal queue.");
  const replacement = await device(member);
  const handoff = await api(operator, path, { action: "recover" });
  await api(operator, path, { action: "recover" }, 409);
  await enroll(replacement, handoff.code, true);
  // Interrupt IAM activation after the provider has confirmed the new key.
  sql(`CREATE FUNCTION refuse_activation() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'Interrupted activation'; END $$;
    CREATE TRIGGER refuse_activation BEFORE UPDATE OF is_active ON iam_user
    FOR EACH ROW WHEN (NEW.is_active AND NOT OLD.is_active) EXECUTE FUNCTION refuse_activation();`);
  await api(operator, path, { action: "confirm" }, 500);
  sql("DROP TRIGGER refuse_activation ON iam_user; DROP FUNCTION refuse_activation();");
  assert.equal((await api(operator, path))[0].recovery, null);
  await operator.page.goto(iam + "/admin/users/" + id);
  const confirmed = operator.page.waitForResponse(
    (r) => r.url() === iam + "/api/v1/" + path && r.request().method() === "POST",
  );
  await operator.page.getByRole("button", { name: "Confirm replacement" }).click();
  assert.equal((await confirmed).status(), 200);
  await signIn(replacement, false);
  await api(operator, path, { action: "iam", allow: true, role: "viewer" });
  await iamSso(replacement);
  await replacement.page.goto(iam + "/preferences");
  assert.equal(await signIn(await addSpare(replacement)), id);
  assert.ok((await api(operator, path)).every((entry) => entry.groups === null));
  await api(person, "me", null, 401);
  console.log("Confirmed replacement retained the subject and left previous grants withdrawn.");
  const restored = await emergency(operator, admin, adminId);
  await api(replacement, "me");
  await api(restored, "users/" + id, { ...details, role: "superadmin" }, 200, "PUT");
  await iamSso(replacement);
  assert.equal((await api(replacement, "me")).role, "superadmin");
  // Keep the first withdrawal open while the other administrator enters the handler.
  sql(`CREATE FUNCTION overlap() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN PERFORM pg_sleep(1); RETURN NEW; END $$;
    CREATE TRIGGER overlap BEFORE UPDATE OF iam_access ON bundled_accounts
      FOR EACH ROW EXECUTE FUNCTION overlap();`);
  const remove = (actor, target) =>
    actor.req.post(iam + "/api/v1/admin/bundled/" + target, {
      headers: { origin: iam },
      data: { action: "iam", allow: false, role: "superadmin" },
    });
  const results = await Promise.all([remove(restored, id), remove(replacement, adminId)]);
  assert.deepEqual(results.map((r) => r.status()).sort(), [200, 403]);
  const [survivor, removed] = results[0].ok() ? [restored, replacement] : [replacement, restored];
  await api(survivor, "me");
  await api(removed, "me", null, 401);
  console.log("Reciprocal withdrawals preserved one authorized superadmin.");

  compose([
    "run",
    "--rm",
    "-T",
    "--no-deps",
    "identity-setup",
    "node",
    "bundled/setup.mjs",
    "close-sessions",
  ]);
  await api(survivor, "me", null, 401);
  console.log("Restore cleanup ended outstanding provider sessions.");
}
try {
  await start();
  await test();
} catch (error) {
  console.error(
    "Installation test failed",
    error.name,
    error.code ?? "",
    error.stack
      ?.split("\n")
      .filter((x) => x.startsWith("    at ") && x.includes(".mjs:"))
      .map((x) => x.split("?")[0])
      .slice(0, 4),
  );
  process.exitCode = 1;
} finally {
  await browser?.close();
  proxy.close();
  if (existsSync(file) || existsSync(run + "/state/.bootstrap")) {
    execFileSync(
      "docker",
      [
        "compose",
        "--env-file",
        existsSync(file) ? file : run + "/state/.bootstrap",
        "down",
        "--volumes",
        "--timeout",
        "3",
      ],
      { cwd: root, stdio: "inherit" },
    );
  }
  rmSync(run, { recursive: true, force: true });
}
