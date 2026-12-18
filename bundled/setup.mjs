import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { drainSessions, provider } from "./provider.mjs";
import { harden } from "./policy.mjs";
import { digest, provision, initial, useEmailLogin } from "./registration.mjs";
import { inspect, replace } from "./transfer.mjs";
import { add, createClient, credentialsFile, redirects, reserve } from "./clients.mjs";
import { rotate } from "./rotate.mjs";

const { ISSUER: issuer, APP_URL, EXPIRY } = process.env;
const dir = "/state";
const read = (name) => readFileSync(dir + "/" + name, "utf8").trim();
const save = (name, data) => writeFileSync(dir + "/" + name, data, { mode: 0o600, flag: "wx", flush: true });
const hex = () => randomBytes(32).toString("hex");

async function ready(fn) {
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      if (await fn()) return;
    } catch {
      /* The service or its projections may be starting. */
    }
    await delay(500);
  }
  throw new Error("Identity service not ready");
}

async function setup(db, action) {
  const settings = JSON.parse(read("installation.json"));
  const { admin, origins } = settings;
  assert.equal(APP_URL, origins.iam);
  assert.equal(issuer, settings.issuer);
  await db.query("BEGIN");
  const apps = Object.keys(origins);
  assert.ok(apps.includes("iam") && apps.every((app) => Object.hasOwn(redirects, app)));
  let plan;
  if (action === "setup") {
    await db.query("LOCK TABLE iam_user,iam_staff_revision IN EXCLUSIVE MODE");
    for (const table of ["iam_user", "iam_staff_revision", "iam_session", "native_identity"]) {
      const { rowCount } = await db.query("SELECT FROM " + table + " LIMIT 1");
      assert.equal(rowCount, 0);
    }
  } else {
    const evidence = JSON.parse(read("transfer.json"));
    plan = await inspect(db, settings, evidence);
    if (action === "review") {
      await db.query("ROLLBACK");
      process.stdout.write(JSON.stringify(plan));
      return;
    }
    assert.equal(plan.checksum, evidence.apply);
  }
  await ready(() => read("keys/operator.pat") && read("keys/login/login.pat"));
  const api = provider(issuer, read("keys/operator.pat"));
  await ready(() => api("GET", "/auth/v1/users/me"));
  const org = (await api("GET", "/management/v1/orgs/me")).org.id;
  const owner = (await api("GET", "/auth/v1/users/me")).user.id;
  const people = (await api("POST", "/v2/users", {})).result.filter((x) => x.human);
  assert.equal(people.length, 1);
  const human = "/v2/users/" + people[0].userId;
  await api("POST", human + "/deactivate", {});
  await ready(async () => (await api("GET", human)).user.state === "USER_STATE_INACTIVE");
  const admins = [];
  for (const [name, role, file] of [
    ["submit", null, "enroll/submit.pat"],
    ["withdraw", "WITHDRAW", "revoker.pat"],
    ["sessions", "READER", "status/sessions.pat"],
    ["recovery", "RECOVER", "recovery.pat"],
  ]) {
    const { id } = await api("POST", "/v2/users/new", {
      organizationId: org,
      username: name,
      machine: { name: "Meldgrove " + name },
    });
    if (role) admins.push({ userId: id, roles: ["ORG_BUNDLED_" + role] });
    const { token } = await api("POST", "/v2/users/" + id + "/pats", { expirationDate: EXPIRY });
    save(file, token);
  }
  const { organizationId } = await api("POST", "/v2/organizations", { name: "Meldgrove members", admins });
  assert.ok(organizationId && organizationId !== org);
  await harden({ api, organizationId, issuer });
  const { id: project } = await api("POST", "/management/v1/projects", { name: "Meldgrove" });
  for (const app of Object.keys(redirects)) {
    const origin = origins[app];
    if (!origin) {
      await reserve({ api, org, app, issuer, save, ready, expiry: EXPIRY, project });
      continue;
    }
    const credentials = await createClient(api, project, app, origin);
    const clientId = credentials.OIDC_CLIENT_ID;
    if (app === "iam") {
      save("iam.json", JSON.stringify({ ...credentials, MEMBERS: organizationId }));
      const displayName = (plan ? plan.from.displayName : settings.adminName)?.trim() || "Administrator";
      const { subject, login } = await provision(api, organizationId, admin, displayName);
      const user = plan
        ? await replace(db, plan, subject)
        : (
            await db.query(
              `INSERT INTO iam_user
     (email,display_name,role,is_active,role_source,oidc_subject,created_at)
     VALUES ($1,$2,'superadmin',true,'local',$3,now()) RETURNING id`,
              [admin, displayName, subject],
            )
          ).rows[0];
      const policy = {
        issuer,
        clientId,
        mode: "local",
        maxAgeSeconds: 900,
        directory: null,
        bundled: APP_URL,
      };
      await db.query("INSERT INTO iam_staff_revision (previous_id,policy,links) VALUES ($1,$2,$3)", [
        plan?.from.revision ?? null,
        policy,
        JSON.stringify([{ userId: Number(user.id), role: "superadmin", subject }]),
      ]);
      await db.query(
        "INSERT INTO bundled_accounts (subject,login,user_id,iam_access) VALUES ($1,$2,$3,true)",
        [subject, login, user.id],
      );
      if (!plan)
        await db.query(
          `INSERT INTO iam_auditevent (actor_label,action,summary,target_type,target_id,details,created_at)
     VALUES ('operator','bundled.bootstrap','Created the first passkey administrator','user',$1,'{}',now())`,
          [user.id],
        );
    } else {
      const token = hex();
      await db.query("INSERT INTO bundled_clients(app,client,digest) VALUES ($1,$2,$3)", [
        app,
        clientId,
        digest(token),
      ]);
      save("clients/" + app + ".env", credentialsFile(app, origin, credentials, token, issuer, APP_URL));
    }
  }
  const { result } = await api("POST", "/v2/users/pats/search", {
    filters: [{ userIdFilter: { id: owner } }],
  });
  assert.ok(result.length === 1 && result[0].userId === owner);
  await api("DELETE", "/v2/users/" + owner + "/pats/" + result[0].id);
  await ready(async () => {
    await assert.rejects(api("GET", "/auth/v1/users/me"), { statusCode: 401 });
    return true;
  });
  unlinkSync(dir + "/keys/operator.pat");
  await db.query("COMMIT");
}

// Repeatable only until the first verified enrollment. No other user can
// ever be selected and the normal recovery rules apply after withdrawal.
async function first(db) {
  await db.query("BEGIN");
  const { rows } = await db.query(`SELECT a.subject,a.login FROM bundled_accounts a
 JOIN iam_user u ON u.id=a.user_id AND u.oidc_subject=a.subject
 JOIN iam_auditevent e ON e.target_type='user' AND e.target_id=u.id::text
 WHERE u.is_active AND u.role='superadmin' AND a.iam_access AND (
   (e.action='bundled.bootstrap' AND u.last_login IS NULL)
   OR (e.action='bundled.transfer' AND e.details->>'subject'=a.subject
     AND (u.last_login IS NULL OR u.last_login<e.created_at)))
 AND NOT EXISTS(SELECT FROM bundled_revocations r WHERE r.subject=a.subject)
 FOR SHARE OF u`);
  assert.equal(rows.length, 1);
  const { subject, login } = rows[0];
  const api = provider(issuer, read("recovery.pat"));
  await ready(() => api("GET", "/v2/users/" + subject));
  const code = await initial(db, api, issuer, subject);
  await db.query("COMMIT");
  process.stdout.write(JSON.stringify({ login, subject, code }));
}

// Operator opt-in. Commit each rename separately so an interrupted run can
// reconcile the current subject and skip previously completed accounts.
async function emailLogins(db) {
  const api = provider(issuer, read("recovery.pat"));
  const { MEMBERS, OIDC_CLIENT_ID } = process.env;
  const { rows } = await db.query(
    "SELECT subject FROM bundled_accounts WHERE login ~ '^member-[0-9a-f]{24}$' ORDER BY user_id",
  );
  let changed = 0;
  for (const { subject } of rows) {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [subject]);
    const {
      rows: [account],
    } = await db.query(
      `SELECT b.subject,b.login,u.id,u.email FROM bundled_accounts b
       JOIN iam_user u ON u.id=b.user_id AND u.oidc_subject=b.subject
       JOIN bundled_access a ON a.subject=b.subject
       JOIN iam_staff_revision r ON r.active AND r.policy->>'bundled'=$4
       WHERE b.subject=$1 AND a.issuer=$2 AND a.client=$3
         AND NOT EXISTS (SELECT FROM bundled_open_recoveries WHERE subject=b.subject)
         AND NOT EXISTS (SELECT FROM bundled_codes WHERE subject=b.subject AND expires>clock_timestamp())
       FOR UPDATE OF b,u FOR SHARE OF r`,
      [subject, issuer, OIDC_CLIENT_ID, APP_URL],
    );
    if (account) {
      await useEmailLogin(api, MEMBERS, account);
      await db.query("UPDATE bundled_accounts SET login=$1 WHERE subject=$2", [account.email, subject]);
      await db.query("DELETE FROM iam_session WHERE user_id=$1", [account.id]);
      await db.query(
        `INSERT INTO iam_auditevent (actor_label,action,summary,target_type,target_id,details,created_at)
         VALUES ('operator','bundled.email_login','Changed sign-in name to account email','user',$1,'{}',now())`,
        [account.id],
      );
      changed++;
    }
    await db.query("COMMIT");
  }
  process.stdout.write(JSON.stringify({ changed, skipped: rows.length - changed }));
}

// Only the installer runs this with the public listeners stopped. Include
// previously unlinked and withdrawn subjects, not only active staff.
async function closeSessions(db) {
  const api = provider(issuer, read("revoker.pat"));
  const { rows } = await db.query(
    "SELECT subject FROM bundled_accounts UNION SELECT subject FROM bundled_revocations",
  );
  assert.ok(rows.length);
  for (const { subject } of rows) {
    assert.match(subject, /^\d{1,32}$/);
    await ready(() => drainSessions(api, subject));
  }
}

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
try {
  const action = process.argv[2];
  if (action === "rotate") await rotate({ issuer, run: dir, expiry: EXPIRY, ready });
  else {
    await db.connect();
    if (["setup", "transfer", "review"].includes(action)) await setup(db, action);
    else if (action === "add" || action === "cancel-add")
      await add({ db, dir, issuer, iam: APP_URL, ready, read, cancel: action === "cancel-add" });
    else if (action === "close-sessions") await closeSessions(db);
    else if (action === "email-logins") await emailLogins(db);
    else if (action === "first") await first(db);
    else throw new Error("Unknown operation");
  }
} catch (error) {
  console.error(
    "Identity setup stopped",
    error.code ?? error.name,
    error.stack
      ?.split("\n")
      .find((x) => x.includes("file:///app/bundled/"))
      ?.trim(),
  );
  process.exitCode = 1;
} finally {
  await db.end();
}
