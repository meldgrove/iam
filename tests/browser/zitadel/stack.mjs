import pins from "../bundled/pins.json" with { type: "json" };
import { rotate } from "../../../bundled/rotate.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, hkdfSync, randomBytes } from "node:crypto";
import {
  existsSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { harden, verifyPolicy } from "../../../bundled/policy.mjs";
import { challenge, provider } from "../../../bundled/provider.mjs";

const hex = (n = 32) => randomBytes(n).toString("hex");
const listener = createServer();
await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
listener.close();

export const issuer = `https://login.localhost:${port}`;
export const iam = `https://iam.localhost:${port}`;
export const hub = `https://hub.localhost:${port}`;

export const clients = ["crm", "event", "helpdesk", "backup"];
export const origin = (app) => "https://" + app + ".localhost:" + port;
process.umask(0o077);
const run = mkdtempSync(tmpdir() + "/iam-zitadel-");
export const vault = run + "/vault";
// Only the explicit upgrade rehearsal starts on the previous minor.
const upgrade = process.argv.includes("--upgrade");
const currentProvider = "v4.23.2@sha256:4faf6b9c782592d2292f608baa730b9f93d24bba0104d0eb77475e7f6be95323";
const earlierProvider = "v4.22.1@sha256:51439038cac3dfeaf866581875ef38152538cc9068f66eed8066581f303cb228";
const project = "iam-zitadel-" + hex(6);
const env = {
  ...process.env,
  IAM_ID: "",
  IAM_SECRET: "",
  COMPOSE_DISABLE_ENV_FILE: "1",
  COMPOSE_REMOVE_ORPHANS: "0",
  PILOT_IAM: process.env.PILOT_IAM || project,
  START: "start-from-init",
  PROVIDER_RELEASE: upgrade ? earlierProvider : currentProvider,
  PROVIDER_KEYS: run + "/keys:/keys",
  BOOTSTRAP_PASSWORD: hex() + "Aa1!",
  READER: hex(),
  RECOVERY: hex(),
  GATE: hex(),
  ENROLL: hex(),
  PILOT_ROLES: JSON.stringify(
    JSON.parse(readFileSync(new URL("../../../bundled/roles.json", import.meta.url), "utf8")),
  ),
  REVOKER: hex(),
  PILOT_TOKEN: hex(),
  RUN: run,
  PILOT_DB: "postgres",
  CALLBACK_NET: "192.0.2." + (randomBytes(1)[0] & 248) + "/29",
  PORT: String(port),
  PILOT_USER: process.getuid() + ":" + process.getgid(),
  EXPIRY: new Date(Date.now() + 3600_000).toISOString(),
  Z_DB: hex(),
  COOKIE_KEY: hex(),
  ISSUER: issuer,
  IAM: iam,
  IAM_DB: hex(),
  IAM_AUTH: hex(),
  IAM_KEY: randomBytes(32).toString("base64url") + "=",
  HEALTH: hex(),
};
for (const app of Object.keys(pins)) {
  const name = app.toUpperCase();
  env["PILOT_" + name] = process.env["PILOT_" + name] || project + "-" + app;
  env[name] = origin(app);
  env[name + "_ID"] = "";
  env[name + "_SECRET"] = "";
  env[name + "_TOKEN"] = hex();
  env[name + "_DB"] = hex();
  env[name + "_KEY"] = randomBytes(32).toString("base64");
  env[name + "_AUTH"] = hex();
}
export function compose(args, body, binary = false) {
  const result = execFileSync("docker", ["compose", "-p", project, "-f", "compose.yaml", ...args], {
    env,
    cwd: import.meta.dirname,
    encoding: binary ? "buffer" : "utf8",
    maxBuffer: binary ? 32 * 1024 * 1024 : undefined,
    input: binary || typeof body === "string" ? body : JSON.stringify(body),
    stdio: ["pipe", "pipe", "inherit"],
  });
  return binary ? result : result.trim();
}

export function destroy() {
  try {
    compose(["down", "--volumes", "--timeout", "4"]);
    if (built.length) execFileSync("docker", ["image", "rm", ...built]);
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
}

export async function ready(fn) {
  for (let n = 0; n < 100; n++) {
    try {
      if (await fn()) return;
    } catch (error) {
      if (n === 99) throw error;
    }
    await sleep(500);
  }
  throw new Error("Pilot service did not start");
}

export let api;
let operatorPort;
export async function endBrowser(sub, apps) {
  assert.match(sub, /^\d{1,32}$/);
  const sid = sql(
    "iam",
    `SELECT pilot_sid FROM iam_session JOIN iam_user ON iam_user.id=user_id WHERE oidc_subject='${sub}'`,
  );
  assert.match(sid, /^\d{1,32}$/);
  const { session } = await api("GET", "/v2/sessions/" + sid);
  assert.equal(session.factors.user.id, sub);
  const login = provider(issuer, readFileSync(run + "/keys/login/login.pat", "utf8").trim(), operatorPort);
  await login("DELETE", "/v2/sessions/" + sid);
  for (const app of apps) {
    await ready(() => sql(app, `SELECT count(*) FROM pilot_logouts WHERE sid='${sid}'`) === "1");
    console.log("Verified signed logout", app);
  }
}
let inspector;
async function startProvider() {
  compose(["up", "-d", "provider.example.invalid"]);
  const port = Number(compose(["port", "provider.example.invalid", "8080"]).split(":").at(-1));
  assert.ok(port > 0);
  operatorPort = port;
  await ready(async () => {
    api = provider(issuer, inspector ?? readFileSync(run + "/keys/operator.pat", "utf8").trim(), port);
    return (
      (await api("GET", "/.well-known/openid-configuration")).issuer === issuer &&
      (await api("GET", "/auth/v1/users/me")).user
    );
  });
  if (inspector) assert.equal(existsSync(run + "/keys/operator.pat"), false);
  return port;
}

export async function startRestoredProvider(verify) {
  env.PILOT_DB = "pilot_restore";
  if (upgrade) {
    // Migrate a copy with all app writers stopped. Roll back by switching
    // to the untouched source, never by downgrading a migrated schema.
    sql("provider", "CREATE DATABASE pilot_trial TEMPLATE pilot_restore");
    env.PILOT_DB = "pilot_trial";
    env.PROVIDER_RELEASE = currentProvider;
    env.START = "start-from-setup";
    await startProvider();
    await verify();
    compose(["stop", "-t", "8", "provider.example.invalid"]);
    env.PILOT_DB = "pilot_restore";
    env.PROVIDER_RELEASE = earlierProvider;
    env.START = "start";
    await startProvider();
    await verify();
    console.log("Verified provider upgrade and pre-traffic rollback to the untouched store.");
    compose(["stop", "-t", "8", "provider.example.invalid"]);
    env.PROVIDER_RELEASE = currentProvider;
    env.START = "start-from-setup";
  }
  await startProvider();
  await verify();
}

export const writers = [
  "proxy",
  ...clients,
  "iam",
  "hub",
  "access",
  "revoker",
  "gate",
  "logout",
  "login",
  "enroll",
  "provider.example.invalid",
];
export async function resume() {
  const port = await startProvider();
  inspector = await rotate({ issuer, port, run, inspector, expiry: env.EXPIRY, ready });
  api = provider(issuer, inspector, port);
  startApps();
}

const policy = { issuer, mode: "local", maxAgeSeconds: 900 };
export function staff(mapping) {
  const cmd = ["exec", "-T", "iam", "cli", "staff"];
  const input = { policy, ...mapping };
  const { review } = JSON.parse(compose([...cmd, "plan"], input));
  assert.match(review, /^[a-f0-9]{64}$/);
  compose([...cmd, "apply", "--review", review], input);
  const links = mapping.bootstrap ? [mapping.bootstrap] : mapping.links;
  assert.deepEqual(
    sql("iam", "SELECT subject FROM bundled_staff").split("\n").sort(),
    links.map((link) => link.subject).sort(),
    "The pilot roster must match the reviewed IAM links",
  );
}

export function people(...args) {
  const body = args.at(-1);
  const input = typeof body === "object" ? args.pop() : undefined;
  return JSON.parse(
    compose(["exec", "-T", "hub", "node", "apps/server/dist/cli.mjs", "people", ...args], input),
  );
}

// The pilot's IAM is an ordinary OIDC client, so it encrypts the ID token of a
// session (Fernet, apps/server/src/core/crypto.ts). The SQL under test belongs
// to the bundled sign-in, which keeps the token readable: so does the trigger
// in sessions.sql, with this function.
/** Lets the database read a stored ID token, as IAM writes it (v2: AES-256-GCM) and as earlier releases did (Fernet). */
export function readableToken(ikm = Buffer.from(env.IAM_KEY, "base64url")) {
  const fernet = ikm.subarray(16).toString("hex");
  const v2 = Buffer.from(hkdfSync("sha256", ikm, "", "meldgrove secret v2", 32)).toString("hex");
  return `CREATE EXTENSION pgcrypto;
    CREATE FUNCTION pilot_token(stored text) RETURNS text LANGUAGE plpgsql AS $$
    DECLARE
      encoded text := translate(split_part(stored, ':', 3), '-_', '+/');
      raw bytea; body bytea; pad bytea;
    BEGIN
      IF stored NOT LIKE 'v2:%' THEN
        raw := decode(translate(stored, '-_', '+/'), 'base64');
        RETURN convert_from(decrypt_iv(substring(raw FROM 26 FOR length(raw) - 57), '\\x${fernet}',
          substring(raw FROM 10 FOR 16), 'aes-cbc/pad:pkcs'), 'UTF8');
      END IF;
      -- pgcrypto has no GCM: its text is XORed with the encrypted counter, from 2 on. The tag is not checked.
      raw := decode(encoded || repeat('=', (4 - length(encoded) % 4) % 4), 'base64');
      body := substring(raw FROM 13 FOR length(raw) - 28);
      FOR i IN 0..length(body) - 1 LOOP
        IF i % 16 = 0 THEN
          pad := encrypt(substring(raw FROM 1 FOR 12) || decode(lpad(to_hex(i / 16 + 2), 8, '0'), 'hex'),
            '\\x${v2}', 'aes-ecb/pad:none');
        END IF;
        body := set_byte(body, i, get_byte(body, i) # get_byte(pad, i % 16));
      END LOOP;
      RETURN convert_from(body, 'UTF8');
    END $$;\n`;
}

export function sql(app, statement) {
  return compose(
    ["exec", "-T", app + "-db.example.invalid", "psql", "-XqAt", "-U", "postgres", "-v", "ON_ERROR_STOP=1"],
    statement,
  );
}

export async function roster(sub, active) {
  assert.match(sub, /^\d+$/);
  await ready(
    () =>
      sql("hub", "SELECT (value->'subjects') ? '" + sub + "' FROM settings WHERE key='iam_pilot_roster'") ===
      (active ? "t" : "f"),
  );
}

const built = [];
export function startApps() {
  compose([
    "up",
    "-d",
    "login",
    "enroll",
    "iam",
    "hub",
    ...clients,
    "access",
    "revoker",
    "gate",
    "logout",
    "proxy",
  ]);
}

export async function start() {
  if (!process.env.PILOT_IAM) {
    execFileSync("docker", ["build", "-t", project, "."], {
      cwd: import.meta.dirname + "/../../..",
      stdio: "inherit",
    });
    built.push(project);
  }
  for (const [app, pin] of Object.entries(pins)) {
    const key = "PILOT_" + app.toUpperCase();
    if (process.env[key]) continue;
    // The standalone Event repository is archived. Compose pulls its pinned image.
    if (app === "event") {
      env[key] = pin;
      continue;
    }
    execFileSync("docker", ["build", "-t", env[key], "https://github.com/meldgrove/" + app + ".git#" + pin], {
      stdio: "inherit",
    });
    built.push(env[key]);
  }
  env.EXPIRY = new Date(Date.now() + 3600_000).toISOString();
  mkdirSync(vault, { mode: 0o700 });
  mkdirSync(vault + "/trust", { mode: 0o700 });
  for (const name of ["keys/login", "enroll", "tls", "status", "withdraw", "logout"])
    mkdirSync(run + "/" + name, { recursive: true, mode: 0o700 });
  writeFileSync(run + "/keys/master.key", hex(16), { mode: 0o600 });
  function certificate(dir, host, names) {
    execFileSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=" + host,
      "-addext",
      "subjectAltName=" + names.map((name) => "DNS:" + name).join(","),
      "-keyout",
      run + "/" + dir + "/key.pem",
      "-out",
      run + "/" + dir + "/ca.crt",
    ]);
    chmodSync(run + "/" + dir + "/ca.crt", 0o644);
  }
  certificate(
    "tls",
    "login.localhost",
    ["login", "iam", "hub", ...clients].map((app) => app + ".localhost"),
  );
  certificate("logout", "logout.example.invalid", ["logout.example.invalid"]);
  certificate("status", "iam.localhost", ["iam.localhost"]);
  writeFileSync(
    run + "/trusted.pem",
    ["tls", "status"].map((dir) => readFileSync(run + "/" + dir + "/ca.crt", "utf8")).join("\n"),
  );
  // The launcher sets umask 077. App containers run as different users
  // and need read access to this bundle of public certificates only.
  chmodSync(run + "/trusted.pem", 0o644);
  compose([
    "up",
    "-d",
    "--wait",
    "logout",
    "provider-db.example.invalid",
    "iam-db.example.invalid",
    "hub-db.example.invalid",
    ...clients.map((app) => app + "-db.example.invalid"),
  ]);
  await startProvider();
  const organizationId = (await api("GET", "/management/v1/orgs/me")).org.id;
  const operator = (await api("GET", "/auth/v1/users/me")).user.id;
  await ready(() => readFileSync(run + "/keys/login/login.pat", "utf8").trim());
  const services = await api("POST", "/v2/users", {});
  // This image also provisions a human owner. Retire that identity before
  // starting Login V2, even though its random password is never used.
  const owners = services.result.filter((user) => user.human);
  assert.equal(owners.length, 1);
  const human = "/v2/users/" + owners[0].userId;
  await api("POST", human + "/deactivate", {});
  await ready(async () => (await api("GET", human)).user.state === "USER_STATE_INACTIVE");
  // Keep every service account outside the managed organization.
  const admins = [];
  async function machine(username, role, file) {
    const { id } = await api("POST", "/v2/users/new", {
      organizationId,
      username,
      machine: { name: "Pilot " + username },
    });
    if (role) admins.push({ userId: id, roles: ["ORG_BUNDLED_" + role] });
    const { token } = await api("POST", "/v2/users/" + id + "/pats", { expirationDate: env.EXPIRY });
    if (file) writeFileSync(run + "/" + file, token, { mode: 0o600 });
    return token;
  }
  const submit = await machine("submit", null, "enroll/submit.pat");
  const withdraw = await machine("withdraw", "WITHDRAW", "revoker.pat");
  const reader = await machine("sessions", "READER", "status/sessions.pat");
  const recovery = await machine("recovery", "RECOVER", "recovery.pat");
  inspector = await machine("inspection", "INSPECT");
  const members = await api("POST", "/v2/organizations", { name: "Pilot members", admins });
  assert.ok(members.organizationId && members.organizationId !== organizationId);
  await harden({ api, organizationId: members.organizationId, issuer });
  const { id } = await api("POST", "/management/v1/projects", { name: "Meldgrove" });
  for (const [name, redirect, auth, logout] of [
    ["IAM", iam + "/oidc/callback/", "POST"],
    ["HUB", hub + "/api/auth/callback/oidc", "BASIC"],
    ...clients.map((app) => [
      app.toUpperCase(),
      origin(app) + (app === "event" ? "/auth/callback" : "/api/auth/callback/oidc"),
      "POST",
      origin(app) + (app === "event" ? "/" : app === "crm" ? "/login" : "/sign-in"),
    ]),
  ]) {
    const client = await api("POST", `/management/v1/projects/${id}/apps/oidc`, {
      name,
      redirectUris: [redirect],
      backChannelLogoutUri: "https://logout.example.invalid:8443/" + name.toLowerCase(),
      ...(logout && { postLogoutRedirectUris: [logout] }),
      idTokenUserinfoAssertion: true,
      responseTypes: ["OIDC_RESPONSE_TYPE_CODE"],
      grantTypes: ["OIDC_GRANT_TYPE_AUTHORIZATION_CODE"],
      appType: "OIDC_APP_TYPE_WEB",
      authMethodType: "OIDC_AUTH_METHOD_TYPE_" + auth,
    });
    env[name + "_ID"] = client.clientId;
    env[name + "_SECRET"] = client.clientSecret;
  }
  assert.match(env.IAM_ID, /^\d{1,32}$/);
  policy.clientId = env.IAM_ID;
  for (const app of ["iam", "hub", ...clients]) compose(["run", "--rm", "-T", app, "migrate"]);
  sql(
    "iam",
    "\\set reader " +
      env.READER +
      "\n\\set revoker " +
      env.REVOKER +
      "\n\\set gate " +
      env.GATE +
      "\n" +
      // This disposable pilot uses the direct staff CLI. Restrict its view to
      // this run's issuer and client. Real transfers must exclude direct links.
      readFileSync(new URL("../../../bundled/access.sql", import.meta.url), "utf8").replace(
        "r.policy ? 'bundled'",
        `NOT (r.policy ? 'bundled') AND r.policy->>'issuer' = '${issuer}' AND r.policy->>'clientId' = '${env.IAM_ID}'`,
      ),
  );

  sql(
    "iam",
    "\\set recovery " +
      env.RECOVERY +
      "\n\\set enroll " +
      env.ENROLL +
      "\n" +
      readFileSync(new URL("../../../bundled/recovery.sql", import.meta.url), "utf8"),
  );
  const listeners = ["iam", "hub", ...clients].map((app) => {
    const password = hex();
    const sid = { iam: "pilot_sid", hub: "oidc_sid", backup: "oidc_sid" }[app] ?? "native_sid";
    const schema = readFileSync(new URL("./sessions.sql", import.meta.url), "utf8")
      .replaceAll("app_sessions", app === "iam" ? "iam_session" : "sessions")
      .replaceAll("app_sid", sid)
      .replaceAll("app_name", app);
    sql(
      app,
      "\\set logout " +
        password +
        "\n" +
        (app === "iam" ? "ALTER TABLE iam_session ADD COLUMN pilot_sid text;\n" + readableToken() : "") +
        schema,
    );
    return { app, client: env[app.toUpperCase() + "_ID"], password };
  });
  writeFileSync(run + "/logout/clients.json", JSON.stringify(listeners), { mode: 0o600 });
  async function create(name) {
    const email = name + "@example.invalid";
    const { id: sub } = await api("POST", "/v2/users/new", {
      organizationId: members.organizationId,
      username: name,
      human: {
        profile: { givenName: "Pilot", familyName: name },
        email: { email, returnCode: {} },
      },
    });
    const { user } = await api("GET", "/v2/users/" + sub);
    return { sub, email, loginName: user.preferredLoginName };
  }
  const admin = await create("admin");
  const member = await create("member");
  const reviewer = await create("reviewer");
  const unlink = await create("unlink");
  for (const { sub } of [admin, member, reviewer]) initial.set(sub, await challenge(api, issuer, sub));
  // Retire the only owner token before exposing any sign-in route.
  const owner = api;
  const { result } = await owner("POST", "/v2/users/pats/search", {
    filters: [{ userIdFilter: { id: operator } }],
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].userId, operator);
  await owner("DELETE", "/v2/users/" + operator + "/pats/" + result[0].id);
  rmSync(run + "/keys/operator.pat");
  await ready(async () => {
    await assert.rejects(owner("GET", "/auth/v1/users/me"), { statusCode: 401 });
    return true;
  });
  env.START = "start";
  env.PROVIDER_KEYS = run + "/keys/master.key:/keys/master.key:ro";
  env.BOOTSTRAP_PASSWORD = "";
  const apiPort = await startProvider();
  const login = readFileSync(run + "/keys/login/login.pat", "utf8").trim();
  for (const token of [reader, withdraw, inspector, recovery]) {
    const client = provider(issuer, token, apiPort);
    await assert.rejects(client("GET", "/v2/users/" + operator), { statusCode: 404 });
    if (token === withdraw || token === recovery)
      await assert.rejects(client("POST", human + "/reactivate", {}), { statusCode: 404 });
  }
  const roles = Object.entries({ login, submit, reader, withdraw, inspector, recovery });
  await verifyPolicy({
    ...Object.fromEntries(roles.map(([role, token]) => [role, provider(issuer, token, apiPort)])),
    subject: unlink.sub,
    issuer,
  });
  console.log("Bootstrap retired. Provider policy and credential restrictions verified.");
  const grants = clients.map((app) => {
    const name = app.toUpperCase();
    const group = { event: "event-organizers", helpdesk: "helpdesk-requesters", crm: "crm-staff" }[app];
    return {
      client: env[name + "_ID"],
      token: env[name + "_TOKEN"],
      subjects: group
        ? { [member.sub]: { groups: [group], protected: false } }
        : { [admin.sub]: { groups: [], protected: true } },
    };
  });
  writeFileSync(run + "/status/clients.json", JSON.stringify(grants), { mode: 0o600 });
  startApps();
  await ready(() => {
    compose([
      "exec",
      "-T",
      "revoker",
      "node",
      "--input-type=module",
      "-e",
      `
      import {request} from "node:http";
      import {existsSync} from "node:fs";
      import assert from "node:assert/strict";
      assert.equal(existsSync("/revoke.pat"),false);
      for(const path of ["/${admin.sub}/1","/v2/users/${admin.sub}/reactivate","/v2/users/${admin.sub}/password"]){
        const status=await new Promise((resolve,reject)=>{
          const req=request({method:"POST",socketPath:"/withdraw/queue",path},res=>resolve(res.statusCode));
          req.on("error",reject);
          req.end();
        });
        assert.equal(status,403);
      }
    `,
    ]);
    return true;
  });
  staff({ bootstrap: { email: admin.email, subject: admin.sub, role: "superadmin" }, links: [] });
  for (const app of ["crm", "helpdesk", "backup"]) {
    const policy = { issuer, clientId: env[app.toUpperCase() + "_ID"], maxAgeSeconds: 60 };
    const principal = { email: admin.email, subject: admin.sub };
    const mapping =
      app === "backup"
        ? { policy: { ...policy, mode: "native" }, admins: [{ ...principal, role: "superadmin" }] }
        : app === "crm"
          ? {
              policy: {
                ...policy,
                mode: "groups",
                native: true,
                pilot: iam,
                claim: "groups",
                roles: [{ group: "crm-staff", role: "member" }],
                teams: [],
              },
              bootstrap: { ...principal, name: "Admin", superadmin: true },
              links: [],
            }
          : {
              policy: { ...policy, mode: "oidc", native: true, source: "id_token" },
              assignments: [
                { ...principal, name: "Admin", role: "superadmin" },
                { name: "Member", email: member.email, subject: member.sub },
              ],
            };
    const cmd = ["exec", "-T", app, "cli", "staff"];
    const { review } = JSON.parse(compose([...cmd, "plan"], mapping));
    assert.match(review, /^[a-f0-9]{64}$/);
    compose([...cmd, "apply", "--review", review], mapping);
  }
  await roster(admin.sub, true);
  return { admin, member, reviewer, unlink };
}

const initial = new Map();
export async function issue(sub, approval) {
  const registration = approval ? await recover(approval, sub) : initial.get(sub);
  assert.ok(registration?.passkeyId, "Registration refused by " + (registration?.denied ?? "setup"));
  initial.delete(sub);
  const { passkeyId, path, options } = registration;
  const code = randomBytes(24).toString("base64url");
  const grant = {
    hash: createHash("sha256").update(code).digest("hex"),
    until: Date.now() + 5 * 60_000,
    path,
    options,
  };
  writeFileSync(run + "/enroll/new", JSON.stringify(grant), { mode: 0o600 });
  renameSync(run + "/enroll/new", run + "/enroll/pending.json");
  return { code, passkeyId };
}

export async function recover(actor, subject, confirm = false) {
  const cookies = actor ? await actor.page.context().cookies(iam) : [];
  const session = cookies.find((c) => c.name === "__Host-iam_session")?.value;
  return JSON.parse(compose(["run", "--rm", "-T", "recovery"], { session, subject, confirm }));
}
