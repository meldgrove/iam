import assert from "node:assert/strict";
import { test } from "node:test";
import { challenge, drainSessions, passkeyIds, verifiedPasskey } from "../../../bundled/provider.mjs";
import { initial, limited, provision, useEmailLogin } from "../../../bundled/registration.mjs";

const member = { subject: "123", login: "member-" + "a".repeat(24), email: "member+key@example.invalid" };
const path = "/v2/users/" + member.subject;
const identity = (username) => ({
  userId: member.subject,
  details: { resourceOwner: "42" },
  human: { email: { email: member.email } },
  username,
  preferredLoginName: username,
});

test("provisioning keeps the IAM display name independent of the required name parts", async () => {
  for (const [name, givenName, familyName, displayName] of [
    ["Ada van der Meer", "Ada", "van der Meer", "Ada van der Meer"],
    ["  Casey  ", "Casey", "Member", "Casey"],
    ["  ", "Meldgrove", "Member", "Meldgrove Member"],
  ]) {
    let user;
    const api = async (method, route, body) => {
      if (method === "GET") {
        assert.equal(route, path);
        return { user };
      }
      assert.equal(method, "POST");
      assert.equal(route, "/v2/users/new");
      assert.deepEqual(body.human.profile, { givenName, familyName, displayName });
      user = identity(body.username);
      return { id: member.subject };
    };
    const account = await provision(api, "42", member.email, name, { pending: true });
    assert.match(account.login, /^member-[a-f0-9]{24}$/);
  }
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

test("only a provider ID reaches a provider path", async () => {
  const unused = async () => assert.fail("No request or query expected");
  const issuer = "https://login.example.invalid";
  for (const id of ["12/reactivate?x=", "../12", "12 ", "", null, undefined, 12, ["12"]]) {
    await assert.rejects(initial({ query: unused }, unused, issuer, id), /Invalid provider ID/);
    await assert.rejects(challenge(unused, issuer, id), /Invalid provider ID/);
    await assert.rejects(passkeyIds(unused, id), /Invalid provider ID/);
    await assert.rejects(drainSessions(unused, id), /Invalid provider ID/);
    await assert.rejects(verifiedPasskey(unused, id, "12", 300_000), /Invalid provider ID/);
  }
});

test("one spare passkey request per account runs at a time, and a few in total", async () => {
  const adding = limited(2);
  const open = [];
  const pending = () => new Promise((resolve) => open.push(resolve));
  const first = adding("1", pending);
  await assert.rejects(adding("1", pending), { code: "Too many requests" });
  const second = adding("2", pending);
  await assert.rejects(adding("3", pending), { code: "Too many requests" });
  assert.equal(open.length, 2);
  open[0]("done");
  assert.equal(await first, "done");
  // A failed request frees its place too.
  await assert.rejects(
    adding("1", async () => {
      throw new Error("Provider down");
    }),
    /Provider down/,
  );
  assert.equal(await adding("1", async () => "again"), "again");
  open[1]();
  await second;
});
