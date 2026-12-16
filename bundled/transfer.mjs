import assert from "node:assert/strict";
import { digest } from "./registration.mjs";

// Called on a new, offline restore. Check again in the transaction that
// replaces the binding. Email is only a cross-check on the reviewed ID.
export async function inspect(db, settings, evidence) {
  await db.query(`LOCK TABLE iam_user,iam_staff_revision,iam_session,switcher_pairs,
    native_identity,native_client,native_binding,native_credential,native_artifact,native_delivery
    IN EXCLUSIVE MODE`);
  async function one(query) {
    const { rows } = await db.query(query + " LIMIT 2");
    assert.equal(rows.length, 1);
    return rows[0];
  }
  const u = await one("SELECT id,email,role,is_active,person_id,role_source,oidc_subject FROM iam_user");
  const r = await one("SELECT id,policy,links FROM iam_staff_revision WHERE active");
  const identity = await one(`SELECT sub,bootstrap_user_id,revision,enabled,privileged,
    code_hash IS NULL AS settled FROM native_identity`);
  assert.ok(Number.isSafeInteger(Number(u.id)) && Number(u.id) > 0);
  assert.ok(u.is_active && u.person_id === null && u.role_source === "local" && u.role === "superadmin");
  assert.equal(u.email, settings.admin);
  assert.ok(identity.enabled && identity.privileged && identity.settled);
  assert.equal(identity.bootstrap_user_id, u.id);
  assert.equal(identity.sub, u.oidc_subject);
  assert.deepEqual(r.links, [{ userId: Number(u.id), role: u.role, subject: identity.sub }]);
  assert.ok(r.policy.native === true && !r.policy.bundled && r.policy.mode === "local");
  const old = new URL(r.policy.issuer);
  assert.ok(old.protocol === "https:" && old.origin === r.policy.issuer);
  for (const url of [settings.issuer, ...Object.values(settings.origins)])
    assert.notEqual(new URL(url).hostname, old.hostname);
  const {
    rows: [counts],
  } = await db.query(
    `SELECT
    (SELECT count(*) FROM native_credential WHERE sub=$1)::int AS credentials,
    (SELECT count(*) FROM native_credential WHERE sub<>$1)::int AS others,
    (SELECT count(*) FROM native_client)::int AS clients,
    (SELECT count(*) FROM native_binding)::int AS bindings,
    (SELECT count(*) FROM iam_session)::int AS sessions,
    (SELECT count(*) FROM iam_connection WHERE secret_data<>'')::int AS encrypted`,
    [identity.sub],
  );
  assert.ok(counts.credentials > 0 && !counts.others && !counts.clients && !counts.bindings);
  const plan = {
    dump: evidence.dump,
    from: {
      userId: u.id,
      email: u.email,
      subject: identity.sub,
      role: u.role,
      revision: r.id,
      identityRevision: identity.revision,
      policy: r.policy,
    },
    counts,
    to: settings,
  };
  return { ...plan, checksum: digest(JSON.stringify([plan, evidence.key])) };
}

export async function replace(db, plan, subject) {
  const { from, to, checksum } = plan;
  // Never reuse the native credentials, tokens, sessions or pair proofs.
  await db.query(`DELETE FROM iam_session; DELETE FROM switcher_pairs;
    DELETE FROM native_artifact; DELETE FROM native_delivery;
    DELETE FROM native_credential; DELETE FROM native_identity`);
  await db.query("UPDATE iam_staff_revision SET active=false WHERE id=$1", [from.revision]);
  await db.query("UPDATE iam_user SET oidc_subject=$1,directory_expires_at=NULL WHERE id=$2", [
    subject,
    from.userId,
  ]);
  const {
    rows: [backup],
  } = await db.query(
    `INSERT INTO iam_user
    (email,display_name,role,is_active,role_source,created_at)
    VALUES ($1,'Backup administrator','superadmin',true,'local',now()) RETURNING id`,
    [to.backupAdmin],
  );
  await db.query(
    `INSERT INTO iam_auditevent (actor_label,action,summary,target_type,target_id,details,created_at)
    VALUES ('operator','bundled.transfer','Replaced native sign-in and staged an unlinked backup administrator',
      'user',$1,$2,now())`,
    [from.userId, { subject, previous: from.revision, backup: backup.id, checksum }],
  );
  return { id: from.userId };
}
