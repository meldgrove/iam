import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import pg from "pg";
import { approvals, custodians, custody, permit } from "../../bundled/custody.mjs";
import { additional, digest, random } from "../../bundled/registration.mjs";

const holders = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")];
const pem = ({ publicKey }) => publicKey.export({ type: "spki", format: "pem" });
const pins = custodians(holders.map(pem));
const parameters = {
  issuer: "https://login.example.invalid",
  app: "https://iam.example.invalid",
  client: "100",
  members: "123",
  subject: "101",
  target: "202",
  pins,
};
const signatures = (message) =>
  holders.map(({ privateKey }) => sign(null, Buffer.from(message), privateKey).toString("base64"));
const approve = (message, proofs = signatures(message)) => message + proofs.join("\n") + "\n";

test("two distinct offline Ed25519 signatures cover the exact identities, purpose and window", () => {
  const keys = holders.map(pem);
  assert.throws(() => custodians([keys[0], keys[0]]));
  assert.throws(() => custodians([keys[0], pem(generateKeyPairSync("x25519"))]));
  assert.throws(() => custodians([keys[0], holders[1].privateKey.export({ type: "pkcs8", format: "pem" })]));
  const row = {
    ...parameters,
    revision: randomUUID(),
    actor: "1",
    recipient: "2",
    passkey: "4",
    withdrawal: "0",
    challenge: randomUUID(),
    fingerprints: pins.fingerprints,
    deadline: new Date(Date.now() + 250000),
  };
  const message = permit(row);
  const proof = signatures(message);
  const signed = approve(message, proof);
  assert.deepEqual(approvals(row, signed, pins), proof);
  for (const payload of [
    approve(message, [proof[0]]),
    approve(message, [proof[0], proof[0]]),
    approve(message, [proof[1], proof[0]]),
    approve(message, [...proof, proof[0]]),
    approve(message.replace("recovery", "access"), proof),
    signed.trim(),
  ])
    assert.throws(() => approvals(row, payload, pins));
  for (const change of [
    { target: "303" },
    { subject: "303" },
    { actor: "8" },
    { recipient: "9" },
    { passkey: "6" },
    { issuer: row.app },
    { app: row.issuer },
    { client: "999" },
    { revision: randomUUID() },
    { challenge: randomUUID() },
    { withdrawal: "1" },
    { fingerprints: pins.fingerprints.toReversed() },
    { nonce: row.challenge },
    { closed: new Date() },
  ])
    assert.throws(() => approvals({ ...row, ...change }, signed, pins));
  for (const deadline of [new Date(Date.now() - 1000), new Date(Date.now() + 600000)]) {
    const changed = { ...row, deadline };
    assert.throws(() => approvals(changed, approve(permit(changed)), pins));
  }
});

const url = process.env.CUSTODY_TEST_DATABASE_URL;
test("arming, a single approved recovery and enforced expiry on PostgreSQL", { skip: !url }, async () => {
  assert.match(new URL(url).pathname, /^\/[a-z_]+_custody_test$/);
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    // All DDL, role creation and test data are rolled back, including on failure.
    await db.query(`BEGIN;
      CREATE TABLE iam_person(id bigint PRIMARY KEY, status text);
      CREATE TABLE iam_user(id bigint PRIMARY KEY, person_id bigint, oidc_subject text UNIQUE, role text,
        role_source text DEFAULT 'local', is_active boolean DEFAULT true, email text, display_name text);
      CREATE TABLE iam_staff_revision(id uuid DEFAULT gen_random_uuid(), active boolean DEFAULT true, policy jsonb, links jsonb);
      CREATE TABLE iam_session(id text, personal boolean DEFAULT false, user_id bigint, staff_revision uuid, id_token text,
        created_at timestamptz DEFAULT now(), expires_at timestamptz DEFAULT now()+interval '1 day');
      CREATE TABLE iam_auditevent(actor_label text, action text, summary text, target_type text,
        target_id text, details jsonb, created_at timestamptz);`);
    for (const name of ["access", "recovery", "directory", "reserve", "passkeys"]) {
      const file = readFileSync(new URL("../../bundled/" + name + ".sql", import.meta.url), "utf8");
      await db.query(file.replace(/:'[a-z]+'/g, () => "'" + randomBytes(32).toString("hex") + "'"));
    }
    const { issuer, app, client, subject, target } = parameters;
    await db.query(`INSERT INTO iam_user(id,oidc_subject,role) VALUES(1,'101','superadmin'),(2,'202','superadmin'),(3,'303','superadmin');
      INSERT INTO bundled_accounts VALUES ('101','a',1,true),('202','b',2,true),('303','c',3,true);
      INSERT INTO iam_session(user_id) VALUES(1),(2);
      INSERT INTO bundled_clients VALUES ('event','987',repeat('a',64));`);
    await db.query("INSERT INTO iam_staff_revision(policy,links) VALUES ($1,$2)", [
      { issuer, clientId: client, bundled: app, mode: "local" },
      JSON.stringify([subject, target, "303"].map((subject, i) => ({ subject, userId: i + 1 }))),
    ]);
    const flush = () => db.query("SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED");
    await flush();
    // Even the credential service needs the owner's current cookie and
    // a recent sign-in. A reserve ceases to qualify once it is armed.
    const cookie = random();
    const claims = Buffer.from(JSON.stringify({ iss: issuer, sub: subject, sid: "444" })).toString(
      "base64url",
    );
    await db.query(
      `UPDATE iam_session SET id=$1,id_token=$2,staff_revision=(SELECT id FROM iam_staff_revision),
       created_at=now()-interval '6 minutes' WHERE user_id=1`,
      [digest(cookie), "header." + claims + ".signature"],
    );
    const deniedAddition = async (token, sub, reason) => {
      const unexpected = () => assert.fail("Unapproved passkey request reached provider");
      assert.deepEqual(await additional(db, unexpected, issuer, client, token, sub), { denied: reason });
    };
    await db.query("SET LOCAL ROLE bundled_recovery");
    await deniedAddition(random(), subject, "iam");
    await deniedAddition(cookie, target, "iam");
    await deniedAddition(cookie, subject, "passkey");
    await db.query("RESET ROLE");
    let sessions = [{ id: "444", factors: { user: { id: subject } } }];
    const api = async (method, path) => {
      if (path === "/v2/users/101" && method === "GET")
        return {
          user: {
            userId: subject,
            state: "USER_STATE_ACTIVE",
            details: { resourceOwner: parameters.members },
          },
        };
      if (path === "/v2/users/101/passkeys/_search")
        return { result: [{ id: "7" }], details: { totalResult: "1" } };
      if (path === "/v2/sessions/search")
        return { sessions, details: { totalResult: String(sessions.length) } };
      assert.equal(path, "/v2/sessions/444");
      assert.equal(method, "DELETE");
      sessions = [];
    };
    async function act(action, extra = {}) {
      const value = await custody(db, { ...parameters, read: api, remove: api, action, ...extra });
      await flush();
      return value;
    }
    const first = async (sql) => (await db.query(sql)).rows[0];
    async function denied(fn) {
      await db.query("SAVEPOINT rejection");
      await assert.rejects(fn);
      await db.query("ROLLBACK TO SAVEPOINT rejection");
    }
    const grant = "INSERT INTO bundled_assignments(subject,app,groups) VALUES ('101','event','{}')";
    await db.query(grant);
    await denied(() => act("arm"));
    await db.query("DELETE FROM bundled_assignments");
    await act("arm");
    await deniedAddition(cookie, subject, "iam");
    assert.equal(sessions.length, 0);
    assert.equal(await first("SELECT FROM iam_session WHERE user_id=1"), undefined);
    assert.equal(await first("SELECT FROM bundled_revocations"), undefined);
    assert.equal((await first("SELECT is_active FROM iam_user WHERE id=1")).is_active, false);
    await denied(() => act("arm"));
    await db.query("SAVEPOINT cancellation");
    await act("close");
    assert.equal((await first("SELECT pending FROM bundled_revocations WHERE subject='101'")).pending, true);
    await denied(() => act("request"));
    await db.query("ROLLBACK TO SAVEPOINT cancellation");
    for (const sql of [
      grant,
      "UPDATE iam_user SET is_active=true WHERE id=1",
      "UPDATE iam_user SET role='admin' WHERE id=1",
      "UPDATE iam_user SET oidc_subject='55' WHERE id=2",
      "INSERT INTO iam_session(user_id) VALUES (1)",
      "DELETE FROM bundled_bindings WHERE id=2",
    ])
      await denied(() => db.query(sql));
    await db.query("SET LOCAL ROLE bundled_recovery");
    await db.query(
      "INSERT INTO bundled_codes (subject,passkey,options,code) VALUES ('303','999','{}','code')",
    );
    await denied(() =>
      db.query("INSERT INTO bundled_codes (subject,passkey,options,code) VALUES ('101','999','{}','wrong')"),
    );
    await db.query("RESET ROLE");
    const message = await act("request");
    await denied(() => act("request"));
    const input = approve(message);
    await denied(() => act("open", { input: input.replace('"withdraw":"202"', '"withdraw":"303"') }));
    await denied(() => act("open", { input, pins: custodians(holders.map(pem).toReversed()) }));
    await act("open", { input });
    await denied(() => act("open", { input }));
    await denied(() => db.query(grant));
    assert.equal(await first("SELECT FROM iam_session WHERE user_id=2"), undefined);
    assert.equal((await first("SELECT pending FROM bundled_revocations WHERE subject='202'")).pending, true);
    assert.equal(await first("SELECT FROM bundled_access WHERE subject='101'"), undefined);
    await db.query(
      "INSERT INTO iam_session(user_id,staff_revision,id,id_token) SELECT 1,id,'cookie','a.b.c' FROM iam_staff_revision",
    );
    assert.equal(
      (await first("SELECT expires_at=expires AS capped FROM iam_session,bundled_reserve")).capped,
      true,
    );
    const approver = (sub) =>
      db.query("SELECT * FROM bundled_approve($1,$2,'cookie',$3)", [issuer, client, sub]);
    assert.equal((await db.query("SELECT FROM bundled_key_owner('cookie','101')")).rowCount, 0);
    assert.equal((await approver(target)).rowCount, 0);
    await db.query("UPDATE iam_user SET is_active=false WHERE id=3");
    await flush();
    await db.query("UPDATE bundled_revocations SET pending=false WHERE subject IN ('202','303')");
    assert.equal((await approver(target)).rowCount, 1);
    assert.equal((await approver("303")).rowCount, 0);
    await db.query("SAVEPOINT earlyclose");
    await act("close");
    await denied(() => act("open", { input }));
    await db.query("ROLLBACK TO SAVEPOINT earlyclose");
    await db.query(`UPDATE bundled_reserve SET opened=clock_timestamp()-interval '2 minutes',
      expires=now()-interval '1 minute',deadline=now()-interval '1 minute'`);
    await denied(() => db.query("INSERT INTO iam_session(user_id) VALUES(1)"));
    await db.query("SET LOCAL ROLE bundled_revoker");
    await db.query("SELECT bundled_expire_reserves()");
    await flush();
    await db.query("RESET ROLE");
    assert.equal((await first("SELECT is_active FROM iam_user WHERE id=1")).is_active, false);
    assert.equal((await first("SELECT pending FROM bundled_revocations WHERE subject='101'")).pending, true);
    assert.equal(await first("SELECT FROM iam_session WHERE user_id=1"), undefined);
    assert.equal((await first("SELECT count(*) FROM iam_auditevent")).count, "4");
    await denied(() => act("open", { input }));
    await denied(() => act("request"));
  } finally {
    await db.query("ROLLBACK").catch(() => {});
    await db.end();
  }
});
