import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { provider } from "./provider.mjs";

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
const run = mkdtempSync(tmpdir() + "/iam-zitadel-");
const project = "iam-zitadel-" + hex(6);
const env = {
  ...process.env,
  IAM_ID: "",
  IAM_SECRET: "",
  COMPOSE_DISABLE_ENV_FILE: "1",
  COMPOSE_REMOVE_ORPHANS: "0",
  PILOT_IAM: process.env.PILOT_IAM || project,
  READER: hex(),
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
export function compose(args, body) {
  return execFileSync("docker", ["compose", "-p", project, "-f", "compose.yaml", ...args], {
    env,
    cwd: import.meta.dirname,
    encoding: "utf8",
    input: typeof body === "string" ? body : JSON.stringify(body),
    stdio: ["pipe", "pipe", "inherit"],
  }).trim();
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
async function startProvider() {
  compose(["up", "-d", "provider.example.invalid"]);
  const apiPort = Number(compose(["port", "provider.example.invalid", "8080"]).split(":").at(-1));
  assert.ok(apiPort > 0);
  await ready(async () => {
    api = provider(issuer, readFileSync(run + "/keys/operator.pat", "utf8").trim(), apiPort);
    return (
      (await api("GET", "/.well-known/openid-configuration")).issuer === issuer &&
      (await api("GET", "/management/v1/orgs/me")).org
    );
  });
}

export async function startRestoredProvider() {
  env.PILOT_DB = "pilot_restore";
  await startProvider();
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
  await ready(() => readFileSync(run + "/keys/login/login.pat", "utf8").trim());
  const { id: machine } = await api("POST", "/v2/users/new", {
    organizationId,
    username: "submit",
    machine: { name: "Enrollment completion" },
  });
  const { token } = await api("POST", `/v2/users/${machine}/pats`, { expirationDate: env.EXPIRY });
  writeFileSync(run + "/enroll/submit.pat", token, { mode: 0o600 });

  const { id: revoker } = await api("POST", "/v2/users/new", {
    organizationId,
    username: "withdraw",
    machine: { name: "Pilot withdrawal" },
  });
  await api("POST", "/management/v1/orgs/me/members", { userId: revoker, roles: ["ORG_USER_MANAGER"] });
  const manager = await api("POST", "/v2/users/" + revoker + "/pats", { expirationDate: env.EXPIRY });
  writeFileSync(run + "/revoker.pat", manager.token, { mode: 0o600 });

  const { id: reader } = await api("POST", "/v2/users/new", {
    organizationId,
    username: "sessions",
    machine: { name: "Pilot session reader" },
  });
  await api("POST", "/admin/v1/members", { userId: reader, roles: ["IAM_OWNER_VIEWER"] });
  const sessionReader = await api("POST", "/v2/users/" + reader + "/pats", { expirationDate: env.EXPIRY });
  writeFileSync(run + "/status/sessions.pat", sessionReader.token, { mode: 0o600 });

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

  async function create(name) {
    const email = name + "@example.invalid";
    const { id: sub } = await api("POST", "/v2/users/new", {
      organizationId,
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
  return { admin, member, reviewer };
}

// The operator authorizes exactly one registration before handing out a code.
// Only the public challenge, the target path and a short-lived hash cross to the page service.
export async function issue(sub) {
  const path = "/v2/users/" + sub + "/passkeys";
  const { passkeyId, publicKeyCredentialCreationOptions } = await api("POST", path, {
    domain: new URL(issuer).hostname,
  });
  const code = randomBytes(24).toString("base64url");
  const grant = {
    hash: createHash("sha256").update(code).digest("hex"),
    until: Date.now() + 5 * 60_000,
    path: path + "/" + passkeyId,
    options: publicKeyCredentialCreationOptions.publicKey,
  };
  writeFileSync(run + "/enroll/new", JSON.stringify(grant), { mode: 0o600 });
  renameSync(run + "/enroll/new", run + "/enroll/pending.json");
  return { code, passkeyId };
}
