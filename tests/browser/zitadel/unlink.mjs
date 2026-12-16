import assert from "node:assert/strict";
import { api, compose, issuer, ready, sql } from "./stack.mjs";

const query = (statement) => sql("iam", statement);

function expectPending(change) {
  query(`DO $$ BEGIN
    ${change}
    SET CONSTRAINTS ALL IMMEDIATE;
    RAISE EXCEPTION 'Pending withdrawal was bypassed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Provider withdrawal still pending' THEN RAISE; END IF;
  END $$;`);
}

// Edit only disposable bindings. Calling staff apply here would close every
// running IAM session, including the operator's.
export async function verifyUnlink(subject) {
  assert.match(subject, /^\d{1,32}$/);
  const state = async () => (await api("GET", "/v2/users/" + subject)).user.state;
  assert.match(await state(), /^USER_STATE_(ACTIVE|INITIAL)$/);
  const identity = `issuer = '${issuer}' AND subject = '${subject}'`;
  const queue = `SELECT revision, pending FROM bundled_revocations WHERE ${identity};`;
  const access = `SELECT version FROM bundled_access WHERE ${identity};`;
  const roster = "SELECT subject, version FROM bundled_access ORDER BY subject;";
  const before = query(roster);
  const id = query(`
    INSERT INTO iam_user (email, display_name, role, role_source, is_active, created_at)
    VALUES ('unlink@example.invalid', 'Unlink', 'viewer', 'local', true, now()) RETURNING id`);
  assert.match(id, /^\d+$/);
  const unlink = `UPDATE iam_staff_revision SET links =
    jsonb_path_query_array(links, '$[*] ? (@.userId != ${id})') WHERE active;`;
  const link = (user, sub = subject) => `
    UPDATE iam_user SET oidc_subject = '${sub}' WHERE id = ${user};
    UPDATE iam_staff_revision SET links = links || jsonb_build_object(
      'userId', ${user}, 'subject', '${sub}', 'role', 'viewer') WHERE active;`;

  query(`BEGIN; ${link(id)} COMMIT;`);
  assert.equal(query(access), id + ":0");

  // Force the commit-time checks, then discard the temporary revision and
  // replacement subject before any consumer can see them.
  const preview = (change) => query(`BEGIN; ${change} SET CONSTRAINTS ALL IMMEDIATE; ${queue} ROLLBACK;`);
  assert.equal(
    preview(`
      WITH previous AS (UPDATE iam_staff_revision SET active = false WHERE active RETURNING policy, links)
      INSERT INTO iam_staff_revision (policy, links) SELECT policy, links FROM previous;
      UPDATE iam_user SET oidc_subject = NULL WHERE id = ${id};
      UPDATE iam_user SET oidc_subject = '${subject}' WHERE id = ${id};`),
    "",
  );
  assert.equal(preview(`UPDATE iam_user SET oidc_subject = NULL WHERE id = ${id};`), "1|t");
  assert.equal(preview(unlink + link(id, "0")), "1|t");
  expectPending(`
    UPDATE iam_user SET is_active = false WHERE id = ${id};
    SET CONSTRAINTS ALL IMMEDIATE;
    UPDATE iam_user SET is_active = true WHERE id = ${id};`);
  expectPending(`
    ${unlink}
    UPDATE iam_user SET oidc_subject = NULL WHERE id = ${id};
    INSERT INTO iam_user (email, display_name, role, role_source, is_active, created_at)
    VALUES ('other@example.invalid', 'Other', 'viewer', 'local', false, now());
    ${link("(SELECT id FROM iam_user WHERE email = 'other@example.invalid')")}`);

  compose(["stop", "-t", "1", "revoker"]);
  try {
    query(unlink);
    assert.equal(query(queue), "1|t");
    assert.equal(query(roster), before);
    expectPending(link(id));
  } finally {
    compose(["start", "revoker"]);
  }
  await ready(() => query(queue) === "1|f");
  assert.equal(await state(), "USER_STATE_INACTIVE");

  // Reuse the now inactive provider fixture. Deleting the IAM account while
  // its reviewed link remains must enqueue the old subject a second time.
  query(`BEGIN; ${link(id)} COMMIT;`);
  assert.equal(query(access), id + ":1");
  query(`DELETE FROM iam_user WHERE id = ${id}`);
  await ready(() => query(queue) === "2|f");
  query(unlink);
  assert.equal(query(roster), before);
  console.log("Unlinking withdrew provider access. Account deletion queued a fresh withdrawal.");
}
