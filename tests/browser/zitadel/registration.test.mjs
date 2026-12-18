import assert from "node:assert/strict";
import { test } from "node:test";
import { challenge, drainSessions, passkeyIds, verifiedPasskey } from "../../../bundled/provider.mjs";
import { accountEmail, initial, limited, provision, useEmailLogin } from "../../../bundled/registration.mjs";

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

test("email verification needs both fresh sessions and the exact member identity", async () => {
  const settings = { issuer: "https://login.example.invalid", client: "5", organizationId: "42" };
  const claims = { iss: settings.issuer, sub: member.subject, sid: "6" };
  const owner = {
    ...settings,
    claims: Buffer.from(JSON.stringify(claims)).toString("base64url"),
    recent: false,
  };
  const db = { query: async () => ({ rows: [owner] }) };
  let user = identity(member.login);
  let verifiedAt = new Date(Date.now() - 600000);
  const api = async (method, route) => {
    assert.equal(method, "GET");
    if (route === "/v2/sessions/6")
      return {
        session: {
          id: "6",
          expirationDate: new Date(Date.now() + 600000),
          factors: { user: { id: member.subject }, webAuthN: { userVerified: true, verifiedAt } },
        },
      };
    assert.equal(route, path);
    return { user };
  };
  const run = (action) =>
    accountEmail(db, api, settings, { ...member, session: "session", action, code: "example" });
  assert.deepEqual(await run("email"), { login: member.login, verified: false });
  assert.deepEqual(await run("sendEmail"), { denied: "passkey" });
  owner.recent = true;
  assert.deepEqual(await run("verifyEmail"), { denied: "passkey" });
  verifiedAt = new Date();
  for (const mismatch of [
    { userId: "9" },
    { details: { resourceOwner: "9" } },
    { human: { email: { email: "other@example.invalid" } } },
  ]) {
    user = { ...identity(member.login), ...mismatch };
    for (const action of ["email", "sendEmail", "verifyEmail"])
      await assert.rejects(run(action), /Identity mismatch/);
  }
  user = identity(member.login);
  user.human.email.isVerified = true;
  assert.deepEqual(await run("email"), { login: member.login, verified: true });
  assert.deepEqual(await run("sendEmail"), { denied: "verified" });
  assert.deepEqual(await run("verifyEmail"), { denied: "verified" });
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
