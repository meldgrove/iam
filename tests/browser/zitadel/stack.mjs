import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
import { challenge, provider } from "./provider.mjs";

const hex = (n = 32) => randomBytes(n).toString("hex");
const listener = createServer();
await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
listener.close();

export const issuer = `https://login.localhost:${port}`;
export const iam = `https://iam.localhost:${port}`;
export const hub = `https://hub.localhost:${port}`;

const commits = {
  hub: "b22857fdc395cd73e97339edf89a54219386835c",
  crm: "2b33e4afd22524ab0ecc8fb9f4a13ad27ccae126",
  event: "9f37958391a23ce08cb443a031c1e9b41aac2a7e",
  helpdesk: "ebb25e27536e39360edf2cc5759655214d610ade",
  backup: "94fa291414c9b66f1d68866e7923f9ca8494a4c0",
};
export const clients = ["crm", "event", "helpdesk", "backup"];
export const origin = (app) => "https://" + app + ".localhost:" + port;
process.umask(0o077);
const run = mkdtempSync(tmpdir() + "/iam-zitadel-");
const project = "iam-zitadel-" + hex(6);
const env = {
  ...process.env,
  IAM_ID: "",
  IAM_SECRET: "",
  COMPOSE_DISABLE_ENV_FILE: "1",
  COMPOSE_REMOVE_ORPHANS: "0",
  PILOT_IAM: process.env.PILOT_IAM || project,
  START: "start-from-init",
  PROVIDER_KEYS: run + "/keys:/keys",
  BOOTSTRAP_PASSWORD: hex() + "Aa1!",
  READER: hex(),
  RECOVERY: hex(),
  PILOT_ROLES: JSON.stringify(JSON.parse(readFileSync(new URL("./roles.json", import.meta.url), "utf8"))),
  REVOKER: hex(),
  PILOT_TOKEN: hex(),
  RUN: run,
  PILOT_DB: "postgres",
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
for (const app of Object.keys(commits)) {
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
let inspector;
async function startProvider() {
  compose(["up", "-d", "provider.example.invalid"]);
  const port = Number(compose(["port", "provider.example.invalid", "8080"]).split(":").at(-1));
  assert.ok(port > 0);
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

export async function startRestoredProvider() {
  env.PILOT_DB = "pilot_restore";
  await startProvider();
}

export const writers = [
  "proxy",
  ...clients,
  "iam",
  "hub",
  "access",
  "revoker",
  "login",
  "enroll",
  "provider.example.invalid",
];
export async function resume() {
  await startProvider();
  startApps();
}

const policy = { issuer, mode: "local", maxAgeSeconds: 900 };
export function staff(mapping) {
  const cmd = ["exec", "-T", "iam", "cli", "staff"];
  const input = { policy, ...mapping };
  const { review } = JSON.parse(compose([...cmd, "plan"], input));
  assert.match(review, /^[a-f0-9]{64}$/);
  compose([...cmd, "apply", "--review", review], input);
}

export function people(...args) {
  const body = args.at(-1);
  const input = typeof body === "object" ? args.pop() : undefined;
  return JSON.parse(
    compose(["exec", "-T", "hub", "node", "apps/server/dist/cli.mjs", "people", ...args], input),
  );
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
  compose(["up", "-d", "login", "enroll", "iam", "hub", ...clients, "access", "revoker", "proxy"]);
}

export async function start() {
  if (!process.env.PILOT_IAM) {
    execFileSync("docker", ["build", "-t", project, "."], {
      cwd: import.meta.dirname + "/../../..",
      stdio: "inherit",
    });
    built.push(project);
  }
  for (const [app, commit] of Object.entries(commits)) {
    const key = "PILOT_" + app.toUpperCase();
    if (process.env[key]) continue;
    execFileSync(
      "docker",
      ["build", "-t", env[key], "https://github.com/meldgrove/" + app + ".git#" + commit],
      { stdio: "inherit" },
    );
    built.push(env[key]);
  }
  env.EXPIRY = new Date(Date.now() + 3600_000).toISOString();
  for (const name of ["keys/login", "enroll", "tls", "status"])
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
    if (role) admins.push({ userId: id, roles: ["ORG_PILOT_" + role] });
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
  policy.clientId = env.IAM_ID;
  for (const app of ["iam", "hub", ...clients]) compose(["run", "--rm", "-T", app, "migrate"]);
  sql(
    "iam",
    "\\set reader " +
      env.READER +
      "\n\\set revoker " +
      env.REVOKER +
      "\n" +
      readFileSync(new URL("./access.sql", import.meta.url), "utf8"),
  );

  sql(
    "iam",
    "\\set recovery " +
      env.RECOVERY +
      "\n" +
      readFileSync(new URL("./recovery.sql", import.meta.url), "utf8"),
  );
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
  for (const token of [login, submit, reader, withdraw, inspector]) {
    const client = provider(issuer, token, apiPort);
    await assert.rejects(
      client("POST", "/v2/users/" + unlink.sub + "/passkeys", { domain: new URL(issuer).hostname }),
      { statusCode: token === submit ? 404 : 403 },
    );
  }
  console.log(
    "Bootstrap token revoked. Sign-in, enrollment, read and withdrawal accounts refused key issuance.",
  );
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

export async function recover(actor, subject) {
  const cookies = actor ? await actor.page.context().cookies(iam) : [];
  const session = cookies.find((c) => c.name === "__Host-iam_session")?.value;
  return JSON.parse(compose(["run", "--rm", "-T", "recovery"], { session, subject }));
}
