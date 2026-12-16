import { unlock } from "./emergency.mjs";
import assert from "node:assert/strict";
import { api, hub, iam, issuer, people, ready, recover, roster, sql } from "./stack.mjs";

async function sessions(sub) {
  const result = await api("POST", "/v2/sessions/search", { queries: [{ userIdQuery: { id: sub } }] });
  return result.sessions ?? [];
}

// Trusted, single-operator rehearsal. The enrollment service never handles an
// administrator session or the provider's management credentials.
export async function protectedRecovery({
  operator,
  adminId,
  reviewer,
  reviewerId,
  member,
  device,
  enroll,
  pause,
  signIn,
  freshSignIn,
  current,
  hubLogin,
  write,
}) {
  const { sub } = operator.person;
  assert.match(sub, /^\d+$/);
  assert.match(reviewer.sub, /^\d+$/);
  assert.notEqual(sub, reviewer.sub);
  assert.ok(Number.isSafeInteger(adminId) && Number.isSafeInteger(reviewerId) && adminId !== reviewerId);
  const hubId = (await current(operator, hub)).id;
  const previous = await sessions(sub);
  assert.equal(previous.length, 3);
  const path = "users/" + adminId;
  const target = await operator.req.get(iam + "/api/v1/" + path);
  assert.equal(target.status(), 200);
  const { email, displayName, role, person } = await target.json();
  assert.equal(role, "superadmin");
  const disabled = { email, displayName, role, personId: person?.id ?? null, isActive: false };

  // Both forbidden attempts use the real IAM route, before touching any passkeys.
  for (const [actor, status] of [
    [operator, 409],
    [member, 403],
  ]) {
    const attempt = await actor.req.put(iam + "/api/v1/" + path, {
      headers: { origin: iam },
      data: disabled,
    });
    assert.equal(attempt.status(), status);
  }
  assert.equal((await current(operator, iam)).id, adminId);

  // Even the reserve passkey grants no IAM access before the two approvals.
  // Open the window only after all interactive review pauses.
  const actor = await device(reviewer);
  await enroll(actor);
  assert.equal((await sessions(reviewer.sub)).length, 0);
  await signIn(actor, false);
  await pause(
    "The reserve identity was denied. Next, approve the emergency window and replace the administrator key.",
  );
  const close = unlock(reviewer.sub, sub);
  assert.equal(await freshSignIn(actor), reviewerId);
  await roster(reviewer.sub, false);
  assert.equal(
    sql(
      "iam",
      `SELECT bool_and(s.expires_at<=r.expires) FROM iam_session s CROSS JOIN bundled_reserve r WHERE s.user_id=${reviewerId}`,
    ),
    "t",
  );
  assert.deepEqual(await recover(operator, sub), { denied: "iam" });
  assert.deepEqual(await recover(actor, sub), { denied: "iam" });
  await write(actor, iam, path, disabled);
  await current(operator, iam, 401);
  await roster(sub, false);
  await current(operator, hub, 401);
  await ready(
    () =>
      sql("iam", `SELECT pending FROM bundled_revocations WHERE issuer='${issuer}' AND subject='${sub}'`) ===
      "f",
  );
  const providerPath = "/v2/users/" + sub;
  assert.equal((await api("GET", providerPath)).user.state, "USER_STATE_INACTIVE");
  assert.equal((await sessions(sub)).length, 0);
  const keys = async () => (await api("POST", providerPath + "/passkeys/_search", {})).result ?? [];
  const original = await keys();
  assert.equal(original.length, 1);
  assert.deepEqual(await recover(null, sub), { denied: "cookie" });
  await freshSignIn(member);
  assert.equal((await current(member, iam)).role, "viewer");
  assert.deepEqual(await recover(member, sub), { denied: "iam" });
  // A stale IAM session must fail even while the passkey proof is fresh.
  const created = sql(
    "iam",
    "SELECT extract(epoch FROM created_at) FROM iam_session WHERE user_id = " + reviewerId,
  );
  assert.match(created, /^\d+(\.\d+)?$/);
  sql("iam", "UPDATE iam_session SET created_at=now()-interval '6 minutes' WHERE user_id = " + reviewerId);
  assert.deepEqual(await recover(actor, sub), { denied: "iam" });
  sql("iam", "UPDATE iam_session SET created_at=to_timestamp(" + created + ") WHERE user_id = " + reviewerId);
  assert.deepEqual(await keys(), original);
  assert.equal((await api("GET", providerPath)).user.state, "USER_STATE_INACTIVE");
  const replacement = await device(operator.person);
  const key = await enroll(replacement, actor, true);
  assert.equal(
    sql("iam", "SELECT approved_by FROM bundled_recoveries WHERE target=" + adminId),
    String(reviewerId),
  );
  assert.notEqual(key, original[0].id);
  await ready(async () => (await keys()).some((item) => item.id === key));
  assert.equal((await keys()).length, 1);

  // The new passkey alone restores neither local account. IAM and Hub
  // each need explicit approval before granting the original privilege.
  await signIn(replacement, false);
  await write(actor, iam, path, { ...disabled, isActive: true });
  await roster(sub, true);
  await replacement.page.goto(iam + "/oidc/authenticate/?next=/api/v1/me");
  await replacement.page.waitForURL(iam + "/api/v1/me");
  const restored = await current(replacement, iam);
  assert.equal(restored.id, adminId);
  assert.equal(restored.role, "superadmin");
  await hubLogin(replacement, false);
  const { target: authority, people: rows } = people("inventory");
  assert.equal(authority.issuer, issuer);
  assert.ok(rows.some((row) => row.id === hubId && row.from === sub));
  const review = { target: authority, id: hubId, subject: sub, reviewed: true };
  const { checksum } = people("superadmin", review);
  people("superadmin", "--apply", checksum, review);
  assert.equal(await hubLogin(replacement), hubId);
  assert.equal((await current(replacement, hub)).role, "superadmin");
  await current(operator, iam, 401);
  await current(operator, hub, 401);
  for (const session of previous)
    await assert.rejects(api("GET", "/v2/sessions/" + session.id), { statusCode: 404 });
  close();
  await current(actor, iam, 401);
  await ready(
    () => sql("iam", `SELECT NOT pending FROM bundled_revocations WHERE subject='${reviewer.sub}'`) === "t",
  );
  assert.equal((await sessions(reviewer.sub)).length, 0);
  console.log("Two offline approvals opened a one-use administrator window. The reserve account is closed.");
  console.log("A different superadmin recovered the account. All prior sessions stayed closed.");
  return replacement;
}
