/* global document */
// Disposable development stacks only. An approved test person must have
// access to IAM and each configured app. The passkey lives only in Chromium.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";

function localOrigin(name) {
  const value = process.env[name];
  const url = new URL(value);
  assert.equal(url.origin, value);
  assert.equal(url.protocol, "https:");
  assert.ok(url.hostname.endsWith(".localhost"), "Use a local development stack");
  return value;
}
const login = localOrigin("OIDC_ISSUER");
const iam = localOrigin("APP_URL");
const accountOnly = process.argv.includes("--account");
const clients = (accountOnly ? [] : ["hub", "crm", "helpdesk", "event", "backups"]).map((name) => ({
  name,
  origin: localOrigin(name.toUpperCase() + "_URL"),
}));
const allowed = new Set([iam, login, ...clients.map((c) => c.origin)]);
assert.equal(allowed.size, 2 + clients.length);
const code = readFileSync(0, "utf8").trim();
assert.ok(/^[A-Za-z0-9_-]{32}$/.test(code));
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });

async function device(credential) {
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  page.setDefaultTimeout(10000);
  await page.route("**/*", (route) =>
    allowed.has(new URL(route.request().url()).origin) ? route.continue() : route.abort(),
  );
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  if (credential) await cdp.send("WebAuthn.addCredential", { authenticatorId, credential });
  else {
    await page.goto(login + "/enroll");
    await page.fill("input", code);
    await page.click("button");
    await page.waitForSelector("form", { state: "hidden" });
    const replay = await page.request.post(login + "/enroll/options", {
      headers: { origin: login },
      data: { code },
    });
    assert.equal(replay.status(), 403);
    const anonymous = await page.request.get(iam + "/api/v1/me");
    assert.equal(anonymous.status(), 401);
  }
  await page.goto(iam + "/oidc/authenticate/?next=/api/v1/me");
  assert.equal(new URL(page.url()).origin, login);
  // A passkey extension can supply the right bytes but a broken assertion serializer.
  if (!credential)
    await page.evaluate(() => {
      globalThis.PublicKeyCredential.prototype.toJSON = () => {
        throw new Error("Extension serializer unavailable");
      };
    });
  await page.click("button");
  await page.waitForURL(iam + "/api/v1/me");
  const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
  assert.equal(credentials.length, 1);
  return { page, credential: credentials[0], cdp, authenticatorId };
}

async function checkAccount({ page, cdp, authenticatorId }) {
  await page.goto(iam + "/preferences");
  const link = page.getByRole("link", { name: "Edit name and passkeys" });
  const accountUrl = await link.getAttribute("href");
  assert.equal(accountUrl, login + "/account?from=iam");
  const anonymous = await browser.newContext({ ignoreHTTPSErrors: true });
  const signedOut = await anonymous.request.get(accountUrl);
  assert.equal(signedOut.headers()["cache-control"], "no-store");
  assert.doesNotMatch(await signedOut.text(), /<input/);
  assert.doesNotMatch(await (await anonymous.request.get(login + "/add")).text(), /id="iam-settings"/);
  await anonymous.close();
  const german = await page.request.get(accountUrl, { headers: { "Accept-Language": "de" } });
  assert.match(await german.text(), /Anzeigename/);
  const standalone = await page.request.get(login + "/account");
  assert.doesNotMatch(await standalone.text(), /id="iam-settings"/);
  await link.click();
  await page.waitForURL(accountUrl);
  const back = page.getByRole("link", { name: "Back to IAM settings" });
  assert.equal(await back.getAttribute("href"), iam + "/preferences");
  const name = page.getByLabel("Display name");
  await name.fill("Test Member");
  const submit = async (button) => {
    await Promise.all([page.waitForEvent("load"), button.click()]);
  };
  await submit(page.getByRole("button", { name: "Save" }));
  assert.equal(await page.getByRole("status").innerText(), "Changes saved.");
  assert.equal(await name.inputValue(), "Test Member");
  assert.equal((await (await page.request.get(iam + "/api/v1/me")).json()).name, "Test Member");
  assert.equal(await page.locator("button.remove").count(), 0);

  // Cancelling the browser's save prompt must keep the account page available to retry.
  await page.evaluate(() => {
    globalThis.navigator.credentials.create = async () => {
      throw new DOMException("Cancelled", "NotAllowedError");
    };
  });
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await page.getByText(/Change failed/).waitFor();
  assert.equal(page.url(), accountUrl);
  await page.reload();

  async function addAndReturn(path, button) {
    // Simulate choosing a second device after the first has verified the addition.
    await page.route(
      login + path + "/verify",
      async (route) => {
        await cdp.send("WebAuthn.clearCredentials", { authenticatorId });
        await route.continue();
      },
      { times: 1 },
    );
    await button.click();
    await page.waitForURL(iam + "/preferences");
    await link.click();
    await page.waitForURL(accountUrl);
  }
  await addAndReturn("/account", page.getByRole("button", { name: "Add a passkey" }));
  const keys = page.getByRole("listitem");
  assert.equal(await keys.count(), 2);
  await keys.last().locator("summary").click();
  await keys.last().getByLabel("Passkey name").fill("Spare key");
  await submit(keys.last().getByRole("button", { name: "Save" }));
  await keys.first().locator("summary").click();
  page.once("dialog", (dialog) => dialog.accept());
  await submit(keys.first().getByRole("button", { name: "Remove passkey" }));
  assert.equal(await keys.count(), 1);
  assert.equal(await keys.locator("strong").textContent(), "Spare key");
  assert.equal(await page.locator("button.remove").count(), 0);
  // The old IAM account button opened /add directly.
  await page.goto(login + "/add");
  await addAndReturn("/add", page.getByRole("button", { name: "Use a passkey" }));
  assert.equal(await keys.count(), 2);
  await back.click();
  await page.waitForURL(iam + "/preferences");
  const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
  const second = await device(credentials[0]);
  const me = await second.page.request.get(iam + "/api/v1/me");
  assert.equal(me.status(), 200);
  assert.equal((await me.json()).name, "Test Member");
  console.log("Verified display name, passkey management and return to IAM from /account and /add.");
}

async function signIn(page) {
  for (const { name, origin } of clients) {
    if (name === "event") await page.goto(origin + "/auth/login");
    else {
      const flow = await page.request.post(origin + "/api/auth/sign-in/social", {
        headers: { origin },
        data: { provider: "oidc", callbackURL: "/" },
      });
      assert.equal(flow.status(), 200, name);
      const { url } = await flow.json();
      assert.equal(new URL(url).origin, login);
      await page.goto(url, { waitUntil: "domcontentloaded" });
    }
    assert.equal(new URL(page.url()).origin, origin, name + " must finish without a second prompt");
  }
}
async function check(page, expected) {
  for (const { name, origin } of [{ name: "iam", origin: iam }, ...clients]) {
    const response = await page.request.get(origin + (name === "event" ? "/api/staff/events" : "/api/v1/me"));
    assert.equal(response.status(), expected, name);
  }
}
async function signOut(page, { name, origin }) {
  // Use a real document on the app origin so its referrer and form policies
  // apply to the cross-origin POST. A missing Origin causes a second prompt.
  await page.goto(origin + (name === "event" ? "/healthz" : "/-/healthz"));
  const path =
    name === "iam" ? "/api/v1/auth/logout" : name === "event" ? "/auth/logout" : "/api/auth/sign-out";
  const response = await page.request.post(origin + path, { headers: { origin }, data: {} });
  assert.equal(response.status(), 200, name);
  const body = await response.json();
  const result = name === "event" ? body.logout : body;
  const target = new URL(name === "iam" ? result.redirect : result.url);
  assert.equal(target.origin, login);
  const id_token_hint = result.idToken ?? result.id_token_hint ?? target.searchParams.get("id_token_hint");
  const post_logout_redirect_uri =
    result.postLogout ??
    result.post_logout_redirect_uri ??
    target.searchParams.get("post_logout_redirect_uri");
  const returnPath = { iam: "/login/", crm: "/login", event: "/" }[name] ?? "/sign-in";
  assert.ok(id_token_hint);
  assert.equal(post_logout_redirect_uri, origin + returnPath);
  const url = target.origin + target.pathname;
  await page.evaluate(
    ({ url, fields }) => {
      const form = document.createElement("form");
      form.method = "post";
      form.action = url;
      for (const [name, value] of Object.entries(fields)) {
        const input = document.createElement("input");
        Object.assign(input, { type: "hidden", name, value });
        form.append(input);
      }
      document.body.append(form);
      form.submit();
    },
    { url, fields: { id_token_hint, post_logout_redirect_uri } },
  );
  await page.waitForURL(post_logout_redirect_uri);
}
async function checkApps() {
  const first = await device();
  await signIn(first.page);
  await check(first.page, 200);
  const second = await device(first.credential);
  await signIn(second.page);
  await check(second.page, 200);
  let current = first;
  let latestCredential = second.credential;
  for (const app of [...clients, { name: "iam", origin: iam }]) {
    if (app !== clients[0]) {
      current = await device(latestCredential);
      latestCredential = current.credential;
      await signIn(current.page);
      await check(current.page, 200);
    }
    await signOut(current.page, app);
    await check(current.page, 401);
    await check(second.page, 200);
    await current.page.context().close();
    console.log("Verified browser-specific sign-out from", app.name);
  }
  console.log("Passkey enrollment, code replay refusal, six-app SSO and browser-specific logout passed.");
}

try {
  if (accountOnly) await checkAccount(await device());
  else await checkApps();
} finally {
  await browser.close();
}
