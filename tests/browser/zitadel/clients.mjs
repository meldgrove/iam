import assert from "node:assert/strict";
import { origin, issuer, sql } from "./stack.mjs";

export async function visit(device, app) {
  const { page, req } = device;
  const before = device.assertions();
  if (app === "event") await page.goto(origin(app) + "/auth/login");
  else {
    const response = await req.post(origin(app) + "/api/auth/sign-in/social", {
      headers: { origin: origin(app) },
      data: { provider: "oidc", callbackURL: "/" },
    });
    assert.equal(response.status(), 200, app);
    const { url } = await response.json();
    assert.equal(new URL(url).origin, issuer);
    await page.goto(url, { waitUntil: "domcontentloaded" });
  }
  await page.waitForURL((u) => u.origin === origin(app) && !u.pathname.startsWith("/api/auth/"));
  assert.equal(device.assertions(), before);
  const account = await check(device, app, 200);
  if (app === "event") assert.equal(account.staff.role, "organizer");
  else {
    const user = app === "crm" ? account.user : account;
    assert.equal(user.email, device.person.email);
    if (app === "crm") assert.equal(user.role, "member");
    if (app === "helpdesk") assert.equal(user.role, "requester");
    if (app === "backup") assert.equal(account.isSuperadmin, true);
  }
  console.log("ZITADEL single sign-on verified", app);
}

export async function check({ req }, app, expected) {
  const path = app === "event" ? "/api/staff/events" : "/api/v1/me";
  const result = await req.get(origin(app) + path, { maxRedirects: 0 });
  assert.equal(result.status(), expected, app);
  if (expected === 200) return result.json();
}

// Advance only the access-check timestamps in the disposable databases.
export async function expired(device, app) {
  const statements = {
    crm: "UPDATE sessions SET native_valid_until=now(); UPDATE staff_links SET valid_until=now()",
    event: "UPDATE sessions SET native_checked=now()-interval '16 minutes'",
    helpdesk:
      "UPDATE sessions SET native_valid_until=now(); UPDATE users SET role_checked_at=now()-interval '16 minutes'",
    // Force a recheck after 30 seconds but inside the 60-second outage
    // grace. Only a definitive denial should close the old session.
    backup:
      "UPDATE sessions SET native_checked_at=now()-interval '40 seconds'; UPDATE users SET native_checked_at=now()-interval '40 seconds'",
  };
  sql(app, statements[app]);
  await check(device, app, 401);
}
