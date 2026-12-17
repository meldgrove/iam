import assert from "node:assert/strict";
import { test } from "node:test";
import { useEmailLogin } from "../../../bundled/registration.mjs";

const member = { subject: "123", login: "member-" + "a".repeat(24), email: "member+key@example.invalid" };
const path = "/v2/users/" + member.subject;
const identity = (username) => ({
  userId: member.subject,
  details: { resourceOwner: "42" },
  human: { email: { email: member.email } },
  username,
  preferredLoginName: username,
});

test("a lost rename response can be retried on the original subject", async () => {
  let user = identity(member.login);
  let changes = 0;
  const api = async (method, route, body) => {
    assert.equal(route, path);
    if (method === "GET") return { user };
    assert.equal(method, "PATCH");
    assert.deepEqual(body, { username: member.email, human: {} });
    changes++;
    user = identity(body.username);
    throw new Error("Lost response");
  };
  await assert.rejects(useEmailLogin(api, "42", member), /Lost response/);
  assert.deepEqual(await useEmailLogin(api, "42", member), { subject: member.subject, login: member.email });
  assert.equal(changes, 1);
});

test("a different subject, organization, email or username prevents a rename", async () => {
  for (const change of [
    { userId: "456" },
    { details: { resourceOwner: "43" } },
    { human: { email: { email: "other@example.invalid" } } },
    { preferredLoginName: "another" },
    identity("member-" + "b".repeat(24)),
  ]) {
    const api = async (method, route) => {
      assert.equal(method, "GET");
      assert.equal(route, path);
      return { user: { ...identity(member.login), ...change } };
    };
    await assert.rejects(useEmailLogin(api, "42", member), /Identity mismatch|Unexpected login/);
  }
});

test("an occupied username fails without looking up or linking the other account", async () => {
  const api = async (method, route) => {
    assert.equal(route, path);
    if (method === "GET") return { user: identity(member.login) };
    assert.equal(method, "PATCH");
    throw new Error("Name taken");
  };
  await assert.rejects(useEmailLogin(api, "42", member), /Name taken/);
});
