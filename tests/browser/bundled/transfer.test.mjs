import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import pg from "pg";
import { inspect, replace } from "../../../bundled/transfer.mjs";

const settings = {
  admin: "admin@example.invalid",
  backupAdmin: "reserve@example.invalid",
  issuer: "https://login.example.invalid",
  origins: {
    iam: "https://iam.example.invalid",
    hub: "https://hub.example.invalid",
    crm: "https://crm.example.invalid",
  },
};
const evidence = { dump: "fixture", key: "key", sourceAdminId: "42" };
const url = process.env.CUSTODY_TEST_DATABASE_URL;

for (const mode of ["local", "groups"]) {
  test("transfer external IAM staff in " + mode + " mode", { skip: !url }, async () => {
    assert.match(new URL(url).pathname, /^\/[a-z_]+_custody_test$/);
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    try {
      // Run separately from custody.test.mjs in its disposable database.
      // Roll back the migrations, role creation and all test data together.
      await db.query(
        "BEGIN; CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations(created_at bigint,hash text)",
      );
      const migrations = new URL("../../../apps/server/drizzle/", import.meta.url);
      for (const name of readdirSync(migrations)
        .sort()
        .filter((file) => file.endsWith(".sql")))
        await db.query(readFileSync(new URL(name, migrations), "utf8"));
      await db.query(`INSERT INTO iam_person(id,first_name,last_name,personal_email,username,job_title,
          person_type,status,source_id,notes,created_at,updated_at,onboarding_paused)
        VALUES(7,'A','Person','','staff','','employee','active','','',now(),now(),false);
        INSERT INTO iam_team(id,name,description,created_at) VALUES(8,'Original','',now());
        INSERT INTO iam_person_teams(person_id,team_id) VALUES(7,8);
        INSERT INTO iam_user(id,display_name,email,is_active,person_id,role,role_source,oidc_subject,created_at,last_login)
        VALUES(42,'Admin','admin@example.invalid',true,NULL,'superadmin','local','old-admin',now(),now()),
              (43,'Member','member@example.invalid',true,7,'approver','local','old-member',now(),now()),
              (44,'Inactive','inactive@example.invalid',false,NULL,'admin','local','old-inactive',now(),NULL),
              (45,'Unassigned','other@example.invalid',true,NULL,'viewer','local',NULL,now(),NULL);
        INSERT INTO iam_session(id,user_id,created_at,expires_at,id_token)
        VALUES('old',42,now(),now()+interval '1 hour','old');
        INSERT INTO switcher_pairs(id,origin,peer,issuer,proof) VALUES('old','iam','hub','old','old')`);
      const groups = mode === "groups";
      if (groups)
        await db.query(`UPDATE iam_user SET role_source='provider',
        directory_expires_at = CASE WHEN id=43 THEN now() ELSE now() + interval '10 minutes' END
        WHERE oidc_subject IS NOT NULL`);
      const links = [
        {
          userId: 42,
          subject: "old-admin",
          role: groups ? "admin" : "superadmin",
          ...(groups && { allowSuperadmin: true }),
        },
        { userId: 43, subject: "old-member", role: "approver" },
        { userId: 44, subject: "old-inactive", role: "admin" },
      ];
      await db.query("INSERT INTO iam_staff_revision(policy,links) VALUES ($1,$2)", [
        {
          issuer: "https://old.example.invalid/realm",
          clientId: "iam",
          mode,
          directory: groups ? "abcd" : null,
          maxAgeSeconds: 600,
        },
        JSON.stringify(links),
      ]);
      for (const name of ["access", "recovery", "directory", "reserve"]) {
        const file = readFileSync(new URL("../../../bundled/" + name + ".sql", import.meta.url), "utf8");
        await db.query(file.replace(/:'[a-z]+'/g, () => "'" + randomBytes(32).toString("hex") + "'"));
      }
      // Old OIDC links must never be treated as bundled identities, even before cutover.
      assert.equal((await db.query("SELECT FROM bundled_staff")).rowCount, 0);
      assert.equal((await db.query("SELECT FROM bundled_bindings")).rowCount, 0);
      const review = (input = evidence) => inspect(db, settings, input);
      await assert.rejects(review({ ...evidence, sourceAdminId: null }));
      await assert.rejects(review({ ...evidence, sourceAdminId: "43" }));
      await assert.rejects(inspect(db, { ...settings, admin: "other@example.invalid" }, evidence));
      await assert.rejects(inspect(db, { ...settings, backupAdmin: "member@example.invalid" }, evidence));
      const plan = await review();
      assert.equal(plan.from.userId, "42");
      assert.equal(plan.staff.length, 4);
      assert.equal(plan.staff.find((u) => u.id === "43").directory_expired, groups ? true : null);
      for (const sql of [
        "UPDATE iam_user SET is_active=false WHERE id=42",
        "UPDATE iam_user SET person_id=NULL WHERE id=43; UPDATE iam_user SET person_id=7 WHERE id=42",
        "UPDATE iam_user SET oidc_subject='wrong-sub' WHERE id=43",
        "INSERT INTO native_binding VALUES('iam','old-admin','stale')",
        ...(groups
          ? [
              "UPDATE iam_user SET directory_expires_at=now() WHERE id=42",
              "UPDATE iam_staff_revision SET links=links #- '{0,allowSuperadmin}'",
            ]
          : []),
      ]) {
        await db.query("SAVEPOINT negative");
        await db.query(sql);
        await assert.rejects(review());
        await db.query("ROLLBACK TO negative");
      }
      await db.query("SAVEPOINT drift; UPDATE iam_user SET role='admin' WHERE id=43");
      assert.notEqual((await review()).checksum, plan.checksum);
      await db.query("ROLLBACK TO drift");
      if (groups) {
        await db.query("SAVEPOINT expired; UPDATE iam_user SET directory_expires_at=now() WHERE id=42");
        await assert.rejects(replace(db, plan, "901"));
        await db.query("ROLLBACK TO expired");
      }
      const admin = await replace(db, await review(), "901");
      assert.equal(admin.id, "42");
      await db.query("INSERT INTO iam_staff_revision(policy,links) VALUES ($1,$2)", [
        { issuer: settings.issuer, clientId: "902", mode: "local", bundled: settings.origins.iam },
        JSON.stringify([{ userId: 42, subject: "901", role: "superadmin" }]),
      ]);
      await db.query("SET CONSTRAINTS ALL IMMEDIATE");
      const rows = async (q) => (await db.query(q)).rows;
      for (const t of ["iam_session", "switcher_pairs", "bundled_revocations"])
        assert.deepEqual(await rows("SELECT * FROM " + t), []);
      assert.deepEqual(await rows("SELECT id,subject FROM bundled_staff"), [{ id: "42", subject: "901" }]);
      assert.deepEqual(
        await rows(`SELECT id,role,is_active,person_id FROM iam_user WHERE id>42 AND
        role_source='local' AND oidc_subject IS NULL AND directory_expires_at IS NULL ORDER BY id`),
        [
          { id: "43", role: "approver", is_active: true, person_id: "7" },
          { id: "44", role: "admin", is_active: false, person_id: null },
          { id: "45", role: "viewer", is_active: true, person_id: null },
        ],
      );
      assert.deepEqual(await rows("SELECT person_id,team_id FROM iam_person_teams"), [
        { person_id: "7", team_id: "8" },
      ]);
      assert.deepEqual((await rows("SELECT links FROM iam_staff_revision WHERE NOT active"))[0].links, links);
    } finally {
      await db.query("ROLLBACK");
      await db.end();
    }
  });
}
