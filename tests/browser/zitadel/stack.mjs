import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

const run = mkdtempSync(tmpdir() + "/iam-zitadel-");
const project = "iam-zitadel-" + hex(6);
const env = {
  ...process.env,
  IAM_ID: "",
  IAM_SECRET: "",
  HUB_ID: "",
  HUB_SECRET: "",
  COMPOSE_DISABLE_ENV_FILE: "1",
  COMPOSE_REMOVE_ORPHANS: "0",
  PILOT_IAM: process.env.PILOT_IAM || project,
  RUN: run,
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
  HUB: hub,
  HUB_DB: hex(),
  HUB_AUTH: hex(),
  HUB_KEY: randomBytes(32).toString("base64"),
};
function compose(args, body) {
  return execFileSync("docker", ["compose", "-p", project, "-f", "compose.yaml", ...args], {
    env,
    cwd: import.meta.dirname,
    encoding: "utf8",
    input: JSON.stringify(body),
    stdio: ["pipe", "pipe", "inherit"],
  }).trim();
}

export function destroy() {
  try {
    compose(["down", "--volumes", "--timeout", "4"]);
    if (built) execFileSync("docker", ["image", "rm", project]);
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

let built = false;
export async function start() {
  if (!process.env.PILOT_IAM) {
    execFileSync("docker", ["build", "-t", project, "."], {
      cwd: import.meta.dirname + "/../../..",
      stdio: "inherit",
    });
    built = true;
  }
  for (const name of ["keys/login", "enroll", "tls"])
    mkdirSync(run + "/" + name, { recursive: true, mode: 0o700 });
  writeFileSync(run + "/keys/master.key", hex(16), { mode: 0o600 });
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
    "/CN=login.localhost",
    "-addext",
    "subjectAltName=DNS:login.localhost,DNS:iam.localhost,DNS:hub.localhost",
    "-keyout",
    run + "/tls/key.pem",
    "-out",
    run + "/tls/ca.crt",
  ]);
  compose([
    "up",
    "-d",
    "--wait",
    "provider-db.example.invalid",
    "iam-db.example.invalid",
    "hub-db.example.invalid",
  ]);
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
  const organizationId = (await api("GET", "/management/v1/orgs/me")).org.id;
  await ready(() => readFileSync(run + "/keys/login/login.pat", "utf8").trim());
  const { id: machine } = await api("POST", "/v2/users/new", {
    organizationId,
    username: "submit",
    machine: { name: "Enrollment completion" },
  });
  const { token } = await api("POST", `/v2/users/${machine}/pats`, { expirationDate: env.EXPIRY });
  writeFileSync(run + "/enroll/submit.pat", token, { mode: 0o600 });

  const { id } = await api("POST", "/management/v1/projects", { name: "Meldgrove" });
  for (const [name, redirect, auth] of [
    ["IAM", iam + "/oidc/callback/", "POST"],
    ["HUB", hub + "/api/auth/callback/oidc", "BASIC"],
  ]) {
    const client = await api("POST", `/management/v1/projects/${id}/apps/oidc`, {
      name,
      redirectUris: [redirect],
      responseTypes: ["OIDC_RESPONSE_TYPE_CODE"],
      grantTypes: ["OIDC_GRANT_TYPE_AUTHORIZATION_CODE"],
      appType: "OIDC_APP_TYPE_WEB",
      authMethodType: "OIDC_AUTH_METHOD_TYPE_" + auth,
    });
    env[name + "_ID"] = client.clientId;
    env[name + "_SECRET"] = client.clientSecret;
  }
  policy.clientId = env.IAM_ID;
  for (const app of ["iam", "hub"]) compose(["run", "--rm", "-T", app, "migrate"]);
  compose(["up", "-d", "login", "enroll", "iam", "hub", "proxy"]);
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
  staff({ bootstrap: { email: admin.email, subject: admin.sub, role: "superadmin" }, links: [] });
  return { admin, member };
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
