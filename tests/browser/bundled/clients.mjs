import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

function sql(compose, app, query) {
  return compose(
    ["exec", "-T", app + "-db.example.invalid", "psql", "-XqAt", "-U", "postgres", "-v", "ON_ERROR_STOP=1"],
    query,
  ).trim();
}

function clientId(compose, app) {
  const value = compose(["exec", "-T", app, "node", "-p", "process.env.OIDC_CLIENT_ID"]).trim();
  assert.match(value, /^\d{1,32}$/, app + " client ID");
  return value;
}

export async function setup({ compose, origin, admin, member, small }) {
  const issuer = origin("login");
  const first = { email: admin.email, subject: admin.sub };
  const second = { email: member.email, subject: member.sub };
  if (small) {
    const cmd = ["exec", "-T", "crm", "cli", "staff", "bundle-first"];
    const body = { ...first, name: "Admin" };
    const { review } = JSON.parse(compose(cmd, body));
    assert.match(review, /^[a-f0-9]{64}$/);
    compose([...cmd, "--review", review], body);
    return;
  }
  const staff = (app, mapping) => {
    const cmd = ["exec", "-T", app, "cli", "staff"];
    const policy = { issuer, clientId: clientId(compose, app), maxAgeSeconds: 60, ...mapping.policy };
    const input = { ...mapping, policy };
    const { review } = JSON.parse(compose([...cmd, "plan"], input));
    assert.match(review, /^[a-f0-9]{64}$/);
    compose([...cmd, "apply", "--review", review], input);
  };
  staff("crm", {
    policy: {
      mode: "groups",
      native: true,
      claim: "groups",
      roles: [{ group: "crm-staff", role: "member" }],
      teams: [],
    },
    bootstrap: { ...first, name: "Admin", superadmin: true },
    links: [],
  });
  staff("helpdesk", {
    policy: { mode: "oidc", native: true, source: "id_token" },
    assignments: [
      { ...first, name: "Admin", role: "superadmin" },
      { ...second, name: "Member" },
    ],
  });
  staff("backup", {
    policy: { mode: "native" },
    admins: [
      { ...first, role: "superadmin" },
      { ...second, role: "admin" },
    ],
  });
  compose(["exec", "-T", "event", "node", "dist/server.mjs", "staff", admin.sub, "superadmin"]);
  // Hub's local review needs a subject recorded by an actual sign-in first.
}

async function current({ req }, origin, app, status) {
  const path = app === "event" ? "/api/staff/events" : "/api/v1/me";
  const result = await req.get(origin(app) + path, { maxRedirects: 0 });
  assert.equal(result.status(), status, app + " staff access");
  if (status === 200) return result.json();
}

async function visit(device, origin, app, person, role) {
  const { page, req } = device;
  const before = device.assertions();
  const base = origin(app);
  if (app === "event") await page.goto(base + "/auth/login", { waitUntil: "domcontentloaded" });
  else {
    const start = await req.post(base + "/api/auth/sign-in/social", {
      headers: { origin: base },
      data: { provider: "oidc", callbackURL: "/", ...(app === "hub" && { errorCallbackURL: "/sign-in" }) },
      maxRedirects: 0,
    });
    assert.equal(start.status(), 200, app + " sign-in");
    const { url } = await start.json();
    const authorize = new URL(url);
    assert.equal(authorize.origin, origin("login"));
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorize.searchParams.get("redirect_uri"), base + "/api/auth/callback/oidc");
    await page.goto(url, { waitUntil: "domcontentloaded" });
  }
  await page.waitForURL((u) => u.origin === base && !u.pathname.startsWith("/api/auth/"));
  assert.equal(device.assertions(), before, app + " prompted for an extra passkey");
  const account = await current(device, origin, app, role ? 200 : 401);
  if (!role) return;
  if (app === "event") assert.equal(account.staff.role, role);
  else {
    const user = app === "crm" ? account.user : account;
    assert.ok(user.email === person.email, app + " signed in a different person");
    if (app === "backup") {
      assert.equal(user.isAdmin, true);
      assert.equal(user.isSuperadmin, role === "superadmin");
    } else assert.equal(user.role, role);
    return user.id;
  }
}

// A compatible Hub checkout is required only for --transfer-hub.
export async function transferHub({ compose, origin, operator, backup, approveBackup }) {
  const people = (args, body) =>
    JSON.parse(
      compose(
        ["run", "--rm", "-T", "--no-deps", "hub", "node", "apps/server/dist/cli.mjs", "people", ...args],
        body,
      ),
    );
  const ownerId = sql(
    compose,
    "hub",
    `
    INSERT INTO settings (key,value) VALUES ('staff_authority',
      '{"issuer":"https://old.example.invalid/realms/staff","mode":"keycloak","client":"hub"}');
    INSERT INTO users (name,email,role,role_source,directory_id,role_checked_at)
      VALUES ('Owner','admin@example.invalid','superadmin','directory','previous',now()) RETURNING id;
    INSERT INTO accounts (provider_id,account_id,user_id) SELECT 'oidc','previous',id FROM users;
    INSERT INTO teams (directory_id,name) VALUES ('old-team','Operations');
    INSERT INTO user_teams SELECT users.id,teams.id FROM users CROSS JOIN teams;
  `,
  );
  const plan = people(["bundle-inventory"]);
  assert.equal(plan.people[0].id, ownerId);
  plan.people[0].to = operator.person.sub;
  plan.people[0].reviewed = true;
  plan.teams[0].reviewed = true;
  const { checksum } = people(["bundle"], plan);
  assert.equal(people(["bundle", "--apply", checksum], plan).applied, true);
  assert.equal(sql(compose, "hub", "SELECT team_id FROM user_teams"), plan.teams[0].id);
  await approveBackup();
  compose(["up", "-d", "hub"]);
  const deadline = Date.now() + 60_000;
  while (true) {
    const row = sql(compose, "hub", "SELECT value->'subjects' FROM settings WHERE key='iam_pilot_roster'");
    if (JSON.parse(row)[backup.person.sub]) break;
    assert.ok(Date.now() < deadline, "Hub did not receive the backup approval");
    await delay(1000);
  }
  assert.equal(await visit(operator, origin, "hub", operator.person, "superadmin"), ownerId);
  assert.equal((await current(operator, origin, "hub", 200)).name, "Original");
  await visit(backup, origin, "hub", backup.person, null);
  const { target, people: rows } = people(["inventory"]);
  const second = rows.find((p) => p.from === backup.person.sub);
  assert.ok(second && second.id !== ownerId);
  const approval = { target, id: second.id, subject: second.from, reviewed: true };
  const reviewed = people(["superadmin"], approval);
  assert.equal(people(["superadmin", "--apply", reviewed.checksum], approval).applied, true);
  assert.equal(await visit(backup, origin, "hub", backup.person, "superadmin"), second.id);
  assert.equal((await current(backup, origin, "hub", 200)).name, "Backup administrator");
  console.log(
    "Hub retained the original owner and membership. Both IAM passkeys signed in as separate Hub superadmins.",
  );
}

// Wait for the worker to read both IAM approvals. Neither one assigns a Hub role.
async function hubAccess({ compose, origin, admin, member, operator, device, small }) {
  const hub = origin("hub");
  const deadline = Date.now() + 60_000;
  while (true) {
    const row = sql(compose, "hub", "SELECT value->'subjects' FROM settings WHERE key='iam_pilot_roster'");
    const roster = row ? JSON.parse(row) : {};
    if (roster[admin.sub] && roster[member.sub]) break;
    assert.ok(Date.now() < deadline, "Hub did not receive both IAM assignments");
    await delay(1000);
  }
  const people = (args, body) =>
    JSON.parse(compose(["exec", "-T", "hub", "node", "apps/server/dist/cli.mjs", "people", ...args], body));
  await visit(operator, origin, "hub", admin, null);
  await visit(device, origin, "hub", member, null);
  const { target, people: rows } = people(["inventory"]);
  assert.deepEqual(target, {
    issuer: origin("login"),
    client: clientId(compose, "hub"),
    mode: "local",
    app: hub,
    bundled: origin("iam"),
  });
  const first = rows.find((p) => p.from === admin.sub);
  const second = rows.find((p) => p.from === member.sub);
  assert.ok(first && second && first.id !== second.id, "Hub did not record two distinct subjects");
  const approval = small
    ? { subject: admin.sub }
    : { target, id: first.id, subject: admin.sub, reviewed: true };
  const operation = small ? "bundle-first" : "superadmin";
  const { checksum } = people([operation], approval);
  assert.match(checksum, /^[a-f0-9]{64}$/);
  assert.equal(people([operation, "--apply", checksum], approval).applied, true);
  assert.equal(await visit(operator, origin, "hub", admin, "superadmin"), first.id);
  const assign = await operator.req.put(hub + "/api/v1/users/" + second.id + "/access", {
    headers: { origin: hub },
    data: { subject: member.sub, role: "member", teams: [] },
    maxRedirects: 0,
  });
  assert.equal(assign.status(), 200, "Hub member assignment");
  assert.equal(await visit(device, origin, "hub", member, "member"), second.id);
}

// Keep the disposable AI client's tokens in memory across the withdrawal.
const grants = new WeakMap();
async function connect({ req }, hub) {
  const redirect = "https://client.example.invalid/callback";
  const registration = await req.post(hub + "/oauth/register", {
    data: { redirect_uris: [redirect], client_name: "Bundle test", token_endpoint_auth_method: "none" },
  });
  assert.equal(registration.status(), 201);
  const { client_id } = await registration.json();
  const verifier = randomBytes(32).toString("base64url");
  const started = await req.get(hub + "/oauth/authorize", {
    params: {
      response_type: "code",
      client_id,
      redirect_uri: redirect,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: hub + "/mcp",
    },
    maxRedirects: 0,
  });
  assert.equal(started.status(), 302);
  const location = new URL(started.headers().location);
  assert.equal(location.origin, hub);
  const id = location.searchParams.get("request");
  assert.ok(id);
  const consent = await req.post(hub + "/api/v1/agents/requests/" + id, {
    headers: { origin: hub },
    data: { approve: true },
  });
  assert.equal(consent.status(), 200);
  const code = new URL((await consent.json()).redirectUrl).searchParams.get("code");
  assert.ok(code);
  const response = await req.post(hub + "/oauth/token", {
    form: {
      client_id,
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
    },
  });
  assert.equal(response.status(), 200);
  const { access_token, refresh_token } = await response.json();
  assert.ok(access_token && refresh_token);
  const tools = async (status) => {
    const result = await req.post(hub + "/mcp", {
      headers: {
        authorization: "Bearer " + access_token,
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      data: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    assert.equal(result.status(), status, "Hub AI access token");
    if (status === 200) assert.ok(Array.isArray((await result.json()).result.tools));
  };
  await tools(200);
  grants.set(req, async () => {
    const refresh = await req.post(hub + "/oauth/token", {
      form: { client_id, grant_type: "refresh_token", refresh_token },
    });
    assert.equal(refresh.status(), 400, "Hub issued a replacement token after withdrawal");
    assert.equal((await refresh.json()).error, "invalid_grant");
    await tools(401);
  });
}

export async function exercise({ compose, origin, admin, member, operator, device, small }) {
  await hubAccess({ compose, origin, admin, member, operator, device, small });
  await connect(device, origin("hub"));
  if (small) {
    await visit(operator, origin, "crm", admin, "superadmin");
    await visit(device, origin, "crm", member, "member");
    console.log("Verified IAM, Hub and CRM with two first-admin approvals.");
    return;
  }
  await visit(operator, origin, "backup", admin, "superadmin");
  for (const [app, role] of Object.entries({
    crm: "member",
    event: "organizer",
    helpdesk: "requester",
    backup: "admin",
  }))
    await visit(device, origin, app, member, role);
  console.log("Verified single sign-on for all five clients and a personal Hub AI grant.");
}

export async function withdrawn({ compose, origin, operator, device, small }) {
  const denied = grants.get(device.req);
  assert.ok(denied, "Missing Hub grant from exercise");
  // Refresh must reject withdrawal even when a cached role is still fresh.
  await denied();
  // Move only the access-check timestamps, leaving browser and token expiry untouched.
  // An unrelated administrator must still pass the same checks.
  const due = {
    hub: "UPDATE sessions SET native_checked_at=now()-interval '14 minutes'; UPDATE users SET role_checked_at=now()-interval '14 minutes' WHERE role_checked_at IS NOT NULL",
    crm: "UPDATE sessions SET native_valid_until=now(); UPDATE staff_links SET valid_until=now() WHERE valid_until IS NOT NULL",
    event: "UPDATE sessions SET native_checked=now()-interval '14 minutes'",
    helpdesk:
      "UPDATE sessions SET native_valid_until=now(); UPDATE users SET role_checked_at=now()-interval '14 minutes' WHERE role_checked_at IS NOT NULL",
    backup:
      "UPDATE sessions SET native_checked_at=now()-interval '40 seconds'; UPDATE users SET native_checked_at=now()-interval '40 seconds' WHERE native_checked_at IS NOT NULL",
  };
  for (const [app, query] of Object.entries(due)) {
    if (small && !["hub", "crm"].includes(app)) continue;
    sql(compose, app, query);
    await current(device, origin, app, 401);
  }
  await current(operator, origin, "hub", 200);
  await current(operator, origin, small ? "crm" : "backup", 200);
  console.log("Verified withdrawal for all connected clients, the Hub AI grant and refresh token.");
}

export async function transferCrm({ compose, origin, operator }) {
  const staff = (args, body) =>
    JSON.parse(compose(["run", "--rm", "-T", "--no-deps", "crm", "cli", "staff", ...args], body));
  const ownerId = sql(
    compose,
    "crm",
    `
    INSERT INTO users (name,email,role) VALUES ('Owner','admin@example.invalid','admin') RETURNING id;
    INSERT INTO staff_policies(policy) VALUES
      ('{"issuer":"https://old.example.invalid","mode":"local","clientId":"crm","maxAgeSeconds":600}');
    INSERT INTO staff_links(revision,user_id,subject,superadmin)
      SELECT staff_policies.id,users.id,'old-subject',true FROM staff_policies CROSS JOIN users;
    INSERT INTO contacts(first_name,owner_id) SELECT 'Sample',id FROM users;
  `,
  );
  const plan = staff(["bundle-inventory"]);
  assert.equal(plan.people.length, 1);
  assert.equal(plan.people[0].id, ownerId);
  assert.equal(plan.people[0].role, "superadmin");
  plan.people[0].to = operator.person.sub;
  plan.people[0].reviewed = true;
  const { review } = staff(["bundle"], plan);
  assert.match(review, /^[a-f0-9]{64}$/);
  assert.ok(staff(["bundle", "--review", review], plan).revision);
  compose(["up", "-d", "crm"]);
  const deadline = Date.now() + 60_000;
  while ((await operator.req.get(origin("crm") + "/-/readyz")).status() !== 200) {
    assert.ok(Date.now() < deadline, "CRM did not start");
    await delay(500);
  }
  assert.equal(await visit(operator, origin, "crm", operator.person, "superadmin"), ownerId);
  assert.equal(sql(compose, "crm", "SELECT owner_id FROM contacts WHERE first_name='Sample'"), ownerId);
  console.log("Transferred CRM owner retained the same account and contact.");
}
