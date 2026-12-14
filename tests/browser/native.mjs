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
const clients = ["hub", "crm", "helpdesk", "event", "backups"].map((name) => ({
  name,
  origin: localOrigin(name.toUpperCase() + "_URL"),
}));
const allowed = new Set([iam, login, ...clients.map((c) => c.origin)]);
assert.equal(allowed.size, 7);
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
  return { page, credential: credentials[0] };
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
try {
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
} finally {
  await browser.close();
}
