import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { provider } from "./provider.mjs";
import { digest } from "./registration.mjs";
import { replace } from "./rotate.mjs";

export const redirects = {
  iam: ["/oidc/callback/", "/login/"],
  hub: ["/api/auth/callback/oidc", "/sign-in"],
  crm: ["/api/auth/callback/oidc", "/login"],
  event: ["/auth/callback", "/"],
  helpdesk: ["/api/auth/callback/oidc", "/sign-in"],
  backup: ["/api/auth/callback/oidc", "/sign-in"],
};

const projects = "/management/v1/projects";
const number = /^\d{1,32}$/;

// Reserve an empty, isolated project, never a placeholder callback. Only
// the offline setup command sees the credential. Retire it before publishing.
export async function reserve({ api, org, app, issuer, save, ready, expiry, project }) {
  const name = "register-" + app;
  const { id } = await api("POST", "/v2/users/new", {
    organizationId: org,
    username: name,
    machine: { name },
  });
  const { id: slot } = await api("POST", projects, { name: "Meldgrove " + app });
  assert.ok(number.test(id) && number.test(slot) && slot !== project);
  await api("POST", projects + "/" + slot + "/members", { userId: id, roles: ["PROJECT_BUNDLED_REGISTER"] });
  const { token } = await api("POST", "/v2/users/" + id + "/pats", { expirationDate: expiry });
  const limited = provider(issuer, token);
  await ready(() => limited("POST", projects + "/" + slot + "/apps/_search", {}));
  await assert.rejects(limited("POST", projects + "/" + project + "/apps/_search", {}), (e) =>
    [403, 404].includes(e.statusCode),
  );
  save("registration/" + app + ".json", JSON.stringify({ slot, id }));
  save("registration/" + app + ".pat", token);
}

async function unpublishedClient(api, base) {
  const { result = [], details } = await api("POST", base + "/_search", {});
  assert.ok(
    Array.isArray(result) && result.length <= 1 && Number(details.totalResult ?? 0) === result.length,
  );
  if (!result.length) return undefined;
  assert.ok(number.test(result[0].id));
  return result[0];
}

export async function createClient(api, project, app, origin, resume = false) {
  const [callback, after] = redirects[app];
  const base = projects + "/" + project + "/apps";
  const config = {
    name: app.toUpperCase(),
    redirectUris: [origin + callback],
    postLogoutRedirectUris: [origin + after],
    backChannelLogoutUri: origin + "/api/auth/backchannel-logout",
    idTokenUserinfoAssertion: true,
    responseTypes: ["OIDC_RESPONSE_TYPE_CODE"],
    grantTypes: ["OIDC_GRANT_TYPE_AUTHORIZATION_CODE"],
    appType: "OIDC_APP_TYPE_WEB",
    authMethodType: app === "hub" ? "OIDC_AUTH_METHOD_TYPE_BASIC" : "OIDC_AUTH_METHOD_TYPE_POST",
  };
  // Only an unpublished slot with the same pending request may recover
  // a lost create response. Never replace an active app's client secret.
  const existing = resume ? await unpublishedClient(api, base) : undefined;
  let clientId, clientSecret;
  if (existing) {
    const { id, name, oidcConfig: oidc } = existing;
    assert.equal(name, config.name);
    // The v1 protobuf JSON response omits zero-valued WEB and BASIC enums.
    const actual = { appType: "OIDC_APP_TYPE_WEB", authMethodType: "OIDC_AUTH_METHOD_TYPE_BASIC", ...oidc };
    for (const key of Object.keys(config).filter((k) => k !== "name"))
      assert.deepEqual(actual[key], config[key]);
    assert.ok(!oidc.devMode && !oidc.additionalOrigins?.length);
    clientId = oidc.clientId;
    ({ clientSecret } = await api("POST", base + "/" + id + "/oidc_config/_generate_client_secret", {}));
  } else {
    ({ clientId, clientSecret } = await api("POST", base + "/oidc", config));
  }
  assert.match(clientId, number);
  assert.match(clientSecret, /^[A-Za-z0-9._~-]{24,}$/);
  return { OIDC_CLIENT_ID: clientId, OIDC_CLIENT_SECRET: clientSecret };
}

export function credentialsFile(app, origin, credentials, token, issuer, iam) {
  const settings = {
    APP_URL: origin,
    OIDC_ISSUER: issuer,
    ...credentials,
    IAM_BUNDLED: 1,
    IAM_BUNDLED_APP: app,
    IAM_ORIGIN: iam,
    IAM_ZITADEL_TOKEN: token,
    ...(app === "hub" ? { DIRECTORY: "local", OIDC_PKCE: 1 } : { IAM_NATIVE: 1 }),
    ...(app === "helpdesk" ? { DIRECTORY: "oidc" } : {}),
  };
  return Object.entries(settings)
    .map(([k, v]) => k + "=" + v + "\n")
    .join("");
}

export async function add({ db, dir, issuer, iam, ready, read, cancel }) {
  // A setup container can outlive its launcher. Finish the previous operation
  // before deciding whether its project is still empty.
  await db.query("SELECT pg_advisory_lock(hashtextextended('bundled.register',0))");
  const { app, origin } = JSON.parse(read("app.pending"));
  assert.ok(
    app !== "iam" &&
      Object.hasOwn(redirects, app) &&
      new URL(origin).origin === origin &&
      origin.startsWith("https://"),
  );
  const file = "registration/" + app;
  const path = dir + "/" + file;
  const saved = path + ".credentials";
  const client = dir + "/clients/" + app + ".env";
  const { slot, id } = JSON.parse(read(file + ".json"));
  assert.ok(number.test(slot) && number.test(id));
  const {
    rows: [current],
  } = await db.query("SELECT client,digest FROM bundled_clients WHERE app=$1", [app]);
  if (cancel) {
    assert.ok(!current && !existsSync(client) && !existsSync(saved) && !existsSync(saved + ".new"));
    const api = provider(issuer, read(file + ".pat"));
    assert.equal(await unpublishedClient(api, projects + "/" + slot + "/apps"), undefined);
    unlinkSync(dir + "/app.pending");
    return;
  }
  if (!existsSync(saved)) {
    assert.ok(!current && !existsSync(client));
    const api = provider(issuer, read(file + ".pat"));
    const credentials = await createClient(api, slot, app, origin, true);
    replace(saved, JSON.stringify({ origin, credentials, token: randomBytes(32).toString("hex") }));
  }
  const record = JSON.parse(read(file + ".credentials"));
  assert.equal(record.origin, origin);
  const { credentials, token } = record;
  const clientId = credentials.OIDC_CLIENT_ID;
  if (existsSync(path + ".pat")) {
    const api = provider(issuer, read(file + ".pat"));
    const me = () => api("GET", "/auth/v1/users/me");
    const account = await me().catch((e) => {
      if (e.statusCode !== 401) throw e;
    });
    if (account) {
      assert.equal(account.user.id, id);
      const { result } = await api("POST", "/v2/users/pats/search", { filters: [{ userIdFilter: { id } }] });
      assert.ok(result.length === 1 && result[0].userId === id && number.test(result[0].id));
      await api("DELETE", "/v2/users/" + id + "/pats/" + result[0].id);
    }
    await ready(async () => {
      await assert.rejects(me(), { statusCode: 401 });
      return true;
    });
    unlinkSync(path + ".pat");
  }
  if (current) {
    assert.equal(current.client, clientId);
    assert.equal(current.digest, digest(token));
  } else {
    await db.query("BEGIN");
    await db.query("INSERT INTO bundled_clients(app,client,digest) VALUES ($1,$2,$3)", [
      app,
      clientId,
      digest(token),
    ]);
    await db.query(
      `INSERT INTO iam_auditevent(actor_label,action,summary,target_type,target_id,details,created_at)
      VALUES ('operator','bundled.register','Registered app for passkey sign-in','app',$1,$2,now())`,
      [app, { origin, clientId }],
    );
    await db.query("COMMIT");
  }
  replace(client, credentialsFile(app, origin, credentials, token, issuer, iam));
}
