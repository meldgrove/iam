import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

const loginPolicy = "/admin/v1/policies/login";
const lifetime = "43200s";
const settings = {
  allowRegister: false,
  allowExternalIdp: false,
  allowDomainDiscovery: false,
  hidePasswordReset: true,
  // IAM sets the username to the email address. Keep lookup by the separate email field disabled.
  disableLoginWithEmail: true,
  disableLoginWithPhone: true,
  forceMfa: true,
  mfaInitSkipLifetime: "0s",
  passwordCheckLifetime: lifetime,
  externalLoginCheckLifetime: lifetime,
  secondFactorCheckLifetime: lifetime,
  multiFactorCheckLifetime: lifetime,
};

// In 4.22 the local sign-in switch also controls passkeys. Require MFA
// and leave only WebAuthn with user verification. Login V2 uses the
// multi-factor check lifetime when it verifies a WebAuthn session.
const policy = { ...settings, allowUsernamePassword: true, passwordlessType: "PASSWORDLESS_TYPE_ALLOWED" };

async function checkSettings(api, context) {
  const { settings: effective } = await api("GET", "/v2/settings/login" + context);
  assert.equal(effective.resourceOwnerType, "RESOURCE_OWNER_TYPE_INSTANCE");
  assert.equal(effective.allowLocalAuthentication, true);
  assert.equal(effective.passkeysType, "PASSKEYS_TYPE_ALLOWED");
  for (const [name, value] of Object.entries(settings)) {
    // The protobuf JSON response omits false booleans.
    assert.equal(effective[name] ?? false, value, name);
  }
  assert.deepEqual(effective.secondFactors ?? [], []);
  assert.deepEqual(effective.multiFactors, ["MULTI_FACTOR_TYPE_U2F_WITH_VERIFICATION"]);
  const { identityProviders } = await api("GET", "/v2/settings/login/idps" + context);
  assert.equal(identityProviders?.length ?? 0, 0);
}

export async function harden({ api, organizationId, issuer }) {
  assert.equal(new URL(issuer).protocol, "https:");
  assert.match(organizationId, /^\d+$/);
  const context = "?ctx.orgId=" + organizationId;
  assert.equal((await api("GET", "/admin/v1/restrictions")).disallowPublicOrgRegistration, true);
  await api("PUT", loginPolicy, policy);
  const current = await api("GET", "/v2/settings/login" + context);
  for (const factor of current.settings.secondFactors ?? []) {
    await api("DELETE", loginPolicy + "/second_factors/" + factor);
  }
  await checkSettings(api, context);
}

export async function verifyPolicy({
  login,
  submit,
  reader,
  withdraw,
  inspector,
  recovery,
  subject,
  issuer,
}) {
  assert.match(subject, /^\d+$/);
  const path = "/v2/users/" + subject;
  const { user } = await inspector("GET", path);
  assert.ok(user.userId === subject && user.username === "unlink" && user.state === "USER_STATE_ACTIVE");
  await checkSettings(login, "?ctx.orgId=" + user.details.resourceOwner);

  const domain = new URL(issuer).hostname;
  const returnCode = { returnCode: {} };
  for (const [role, api] of Object.entries({ login, submit, reader, withdraw, inspector, recovery })) {
    // These two endpoints check the caller's organization. Other calls
    // check the target user's organization. No membership gives a 404.
    const caller = { statusCode: role === "login" ? 403 : 404 };
    await assert.rejects(api("PUT", loginPolicy, policy), caller, role + " policy change");
    await assert.rejects(
      api("POST", path + "/passkeys/registration_link", returnCode),
      caller,
      role + " link",
    );

    if (role === "recovery") continue;
    const target = { statusCode: role === "submit" ? 404 : 403 };
    const denied = (operation, body) =>
      assert.rejects(api("POST", path + "/" + operation, body), target, role + " " + operation);
    await denied("passkeys", { domain });
    await denied("u2f", { domain });
    await denied("totp", {});
    await denied("otp_email", {});
    await denied("otp_sms", {});
    await denied("recovery_codes", { count: 1 });

    // Deactivation and password changes share user.write. The privileged
    // service must restrict both withdrawal and recovery to fixed operations.
    if (role === "withdraw") continue;
    await denied("invite_code", returnCode);
    await denied("password_reset", returnCode);
    const newPassword = { password: randomBytes(32).toString("hex") + "Aa1!" };
    await denied("password", { newPassword });
    const human = { password: { password: newPassword } };
    await assert.rejects(api("PATCH", path, { human }), target, role + " password update");
  }
  const methods = await inspector("GET", path + "/authentication_methods");
  assert.deepEqual(methods.authMethodTypes ?? [], []);
}
