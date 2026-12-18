import assert from "node:assert/strict";
import { digest } from "./registration.mjs";

async function requireDirectoryGrant(db, id) {
  const valid = await db.query(
    "SELECT FROM iam_user WHERE id=$1 AND directory_expires_at>clock_timestamp()",
    [id],
  );
  assert.equal(valid.rowCount, 1);
}

// Called on a new, offline restore. Check again in the transaction that
// replaces the binding. Email is only a cross-check on the reviewed ID.
export async function inspect(db, settings, evidence) {
  await db.query(`LOCK TABLE iam_user,iam_staff_revision,iam_session,switcher_pairs,
    native_identity,native_client,native_binding,native_credential,native_artifact,native_delivery
    IN EXCLUSIVE MODE`);
  const { rows: active } = await db.query(
    "SELECT id,policy,links FROM iam_staff_revision WHERE active LIMIT 2",
  );
  assert.equal(active.length, 1);
  const [{ id: revision, policy, links }] = active;
  const native = policy.native === true;
  const groups = policy.mode === "groups";
  assert.ok(policy.bundled === undefined && (native || policy.native === undefined));
  assert.ok((policy.mode === "local" || (groups && !native)) && policy.clientId);
  const old = new URL(policy.issuer);
  assert.ok(old.protocol === "https:" && !old.username && !old.password && !old.search && !old.hash);
  if (native) assert.equal(old.origin, policy.issuer);
  for (const url of Object.values(settings.origins)) assert.notEqual(new URL(url).hostname, old.hostname);
  if (settings.retainNativeIssuer === true) {
    // The opt-in is part of the reviewed settings. Only the original standalone
    // issuer has disjoint IDs from the new provider's numeric clients and users.
    assert.ok(native && policy.directory === null && policy.issuer === settings.issuer);
    assert.ok(typeof policy.clientId === "string" && !/^\d+$/.test(policy.clientId));
    const history = await db.query(
      "SELECT policy->>'issuer' AS issuer FROM iam_staff_revision WHERE NOT active",
    );
    for (const row of history.rows) assert.notEqual(new URL(row.issuer).hostname, old.hostname);
    assert.equal((await db.query("SELECT FROM native_delivery LIMIT 1")).rowCount, 0);
  } else {
    assert.equal(settings.retainNativeIssuer, undefined);
    assert.notEqual(new URL(settings.issuer).hostname, old.hostname);
  }

  const { rows: staff } =
    await db.query(`SELECT id,email,display_name,role,is_active,person_id,role_source,oidc_subject,
      CASE WHEN role_source='provider' THEN coalesce(directory_expires_at<=clock_timestamp(),true) END AS directory_expired
      FROM iam_user ORDER BY id`);
  if (native) {
    assert.equal(staff.length, 1);
    assert.ok(evidence.sourceAdminId == null);
  }
  const u = native ? staff[0] : staff.find((user) => user.id === evidence.sourceAdminId);
  assert.ok(u?.is_active && u.person_id === null && u.role === "superadmin" && u.oidc_subject);
  assert.equal(u.email, settings.admin);
  assert.ok(!staff.some((user) => user.email.toLowerCase() === settings.backupAdmin));

  // Preserve the reviewed historical links. Only the chosen administrator
  // gets a new subject. Every other staff member must enroll individually.
  const mapped = new Map(links.map((link) => [link.userId, link]));
  assert.equal(links.length, mapped.size);
  assert.equal(links.length, staff.filter((user) => user.oidc_subject !== null).length);
  for (const user of staff) {
    const id = Number(user.id);
    assert.ok(Number.isSafeInteger(id) && id > 0);
    if (user.oidc_subject === null) continue;
    assert.equal(mapped.get(id)?.subject, user.oidc_subject);
    assert.equal(user.role_source, groups ? "provider" : "local");
  }
  const link = mapped.get(Number(u.id));
  if (groups) {
    // An expired or withdrawn directory role cannot bootstrap local access.
    assert.equal(link.allowSuperadmin, true);
    await requireDirectoryGrant(db, u.id);
  } else assert.equal(link.role, "superadmin");

  const { rows: identities } = await db.query(`SELECT sub,bootstrap_user_id,revision,enabled,privileged,
    code_hash IS NULL AS settled FROM native_identity LIMIT 2`);
  assert.equal(identities.length, native ? 1 : 0);
  const [identity] = identities;
  if (native) {
    assert.ok(identity.enabled && identity.privileged && identity.settled);
    assert.equal(identity.bootstrap_user_id, u.id);
    assert.equal(identity.sub, u.oidc_subject);
    if (settings.retainNativeIssuer)
      assert.ok(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(identity.sub));
    assert.deepEqual(links, [{ userId: Number(u.id), role: u.role, subject: identity.sub }]);
  }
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
    [u.oidc_subject],
  );
  assert.ok(!counts.clients && !counts.others && (native ? counts.credentials > 0 : !counts.credentials));
  // IAM's own sign-in records an access check even without registered apps.
  if (counts.bindings) {
    assert.ok(native && counts.bindings === 1);
    const {
      rows: [binding],
    } = await db.query("SELECT client,sub FROM native_binding");
    assert.equal(binding.client, policy.clientId);
    assert.equal(binding.sub, u.oidc_subject);
  }
  const plan = {
    dump: evidence.dump,
    from: {
      userId: u.id,
      email: u.email,
      displayName: u.display_name,
      subject: u.oidc_subject,
      role: u.role,
      revision,
      identityRevision: identity?.revision,
      policy,
    },
    staff,
    counts,
    to: settings,
  };
  return { ...plan, checksum: digest(JSON.stringify([plan, evidence.key])) };
}

export async function replace(db, plan, subject) {
  const { from, to, checksum } = plan;
  // Provider initialization can outlast the directory approval.
  if (from.policy.mode === "groups") await requireDirectoryGrant(db, from.userId);
  // Never reuse the native credentials, tokens, sessions or pair proofs.
  await db.query(`DELETE FROM iam_session; DELETE FROM switcher_pairs;
    DELETE FROM native_artifact; DELETE FROM native_delivery;
    DELETE FROM native_binding; DELETE FROM native_credential; DELETE FROM native_identity`);
  await db.query("UPDATE iam_staff_revision SET active=false WHERE id=$1", [from.revision]);
  // Clear all links first. A numeric subject can exist at both issuers.
  await db.query("UPDATE iam_user SET oidc_subject=NULL,directory_expires_at=NULL,role_source='local'");
  await db.query("UPDATE iam_user SET oidc_subject=$1 WHERE id=$2", [subject, from.userId]);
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
    VALUES ('operator','bundled.transfer','Replaced staff sign-in and staged an unlinked backup administrator',
      'user',$1,$2,now())`,
    [
      from.userId,
      {
        subject,
        previous: from.revision,
        backup: backup.id,
        checksum,
        retainNativeIssuer: to.retainNativeIssuer,
      },
    ],
  );
  return { id: from.userId };
}
