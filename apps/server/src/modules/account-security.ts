import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";
import { z } from "zod";
import type { AccountSecurity } from "@iam/shared/api/access";
import { isEmail } from "@iam/shared/email";
import { bundledClaims, identityService } from "../auth/bundled";
import { forgetAccount, rememberAccount, rememberedAccount } from "../auth/remembered-account";
import { cookieName, currentSession, personalProof } from "../auth/session";
import { config } from "../config";
import { AppError, notFound, unauthorized } from "../core/errors";
import type { User } from "../db/schema";
import { record } from "../engine/audit";
import { emailConnection, sendEmail } from "../engine/email";
import type { AppEnv } from "../http/env";
import { jsonBody } from "../http/middleware";
import { rateLimit } from "../http/rate-limit";

/** The session that manages its own account: staff, or "My access". */
export type Own = { user: User; idToken: string; proof: string };
type SelfEnv = { Variables: AppEnv["Variables"] & { own: Own } };
export const ownSession: MiddlewareHandler<SelfEnv> = async (c, next) => {
  if (!config().IAM_BUNDLED) throw notFound();
  const personal = !c.get("user");
  const session = await currentSession(c, personal);
  const cookie = getCookie(c, cookieName("iam_session"));
  if (!session || !cookie) throw unauthorized();
  c.set("own", { ...session, proof: personal ? personalProof(cookie) : cookie });
  await next();
};

const router = new Hono<AppEnv>();
export const ownLimit = (name: string, count: number, windowSeconds: number) =>
  rateLimit<SelfEnv>({
    name,
    limit: count,
    windowSeconds,
    keyOf: (c) => String(c.get("own").user.id),
  });

async function delivery(): Promise<AccountSecurity["delivery"]> {
  if (config().READ_ONLY) return "readOnly";
  return (await emailConnection()) ? "available" : "unconfigured";
}

const emailResponse = z.union([
  z.object({ denied: z.string() }),
  z.object({ verified: z.boolean(), login: z.string().min(1).max(512) }),
  z.object({ verificationCode: z.string().min(1).max(128).regex(/^\S+$/) }),
  z.object({ verified: z.literal(true) }),
]);
const unavailable = () =>
  new AppError(
    503,
    "email_unavailable",
    "Could not check email verification. Refresh the page and try again.",
  );

export const reauth = () => new AppError(403, "native_reauth", "Verify your passkey again.");

/**
 * An action of the credential service on the person's own account. Without a
 * usable answer (none, an unreadable one, or "it failed") nobody knows what
 * happened: `unavailable` says so. The caller handles every other refusal,
 * and audits a change that failed.
 */
export async function ownCredentials<T extends object>(
  { user, proof }: Own,
  operation: { action: string } & Record<string, unknown>,
  answer: z.ZodType<T>,
  unavailable: () => AppError,
): Promise<T> {
  const result = answer.safeParse(
    await identityService("/control/actions", {
      ...operation,
      subject: user.oidcSubject,
      session: proof,
    }).catch(() => null),
  );
  if (!result.success) throw unavailable();
  const denied = "denied" in result.data ? result.data.denied : undefined;
  if (denied === "service") throw unavailable();
  if (denied === "passkey") throw reauth();
  return result.data;
}

async function emailAction(
  own: Own,
  operation: { action: "email" | "sendEmail" } | { action: "verifyEmail"; code: string },
) {
  const response = await ownCredentials(
    own,
    { ...operation, email: own.user.email },
    emailResponse,
    unavailable,
  );
  if (!("denied" in response)) return response;
  if (response.denied === "verified")
    throw new AppError(409, "already_verified", "This email is already verified. Refresh the page.");
  if (response.denied === "code")
    throw new AppError(
      422,
      "invalid_code",
      "This code is incorrect or expired. Try the latest code or request a new one.",
    );
  throw unavailable();
}

router.get("/me/security", ownSession, ownLimit("account-security", 60, 60), async (c) => {
  const own = c.get("own");
  const claims = bundledClaims(own.idToken);
  if (!claims) throw unauthorized();
  const result = await emailAction(own, { action: "email" });
  if (!("login" in result)) throw unavailable();
  return c.json({
    email: own.user.email,
    login: result.login,
    verified: result.verified,
    delivery: await delivery(),
    authenticatedAt: new Date(claims.auth_time * 1000).toISOString(),
    remembered: (await rememberedAccount(c))?.subject === own.user.oidcSubject,
  } satisfies AccountSecurity);
});

router.post("/me/browser", ownSession, ownLimit("remember-account", 10, 60), async (c) => {
  const { remember } = await jsonBody(c, z.strictObject({ remember: z.boolean() }));
  const { user } = c.get("own");
  if (!user.oidcSubject) throw unauthorized();
  await record(
    "bundled.browser_preference",
    remember ? "Chose to remember this account" : "Chose to forget this account",
    {
      actor: user,
      target: { type: "user", id: user.id },
    },
  );
  if (remember) rememberAccount(c, user.oidcSubject);
  else forgetAccount(c);
  return c.json({ ok: true });
});

const empty = z.strictObject({});
const confirmation = z.strictObject({ code: z.string().trim().min(1).max(128).regex(/^\S+$/) });
router.post(
  "/me/email/send",
  bodyLimit({ maxSize: 1024 }),
  ownSession,
  ownLimit("send-email-code", 3, 300),
  async (c) => {
    await jsonBody(c, empty);
    const own = c.get("own");
    const actor = own.user;
    if ((await delivery()) !== "available" || !isEmail(actor.email))
      throw new AppError(
        409,
        "mail_disabled",
        "IAM cannot send email to this address. Contact your administrator.",
      );
    const audit = { actor, target: { type: "user", id: actor.id } };
    try {
      const result = await emailAction(own, { action: "sendEmail" });
      if (!("verificationCode" in result)) throw unavailable();
      const sent = await sendEmail(
        [actor.email],
        "Verify your email address in Meldgrove IAM",
        [
          "Enter this code in your account settings at " +
            config().APP_URL +
            " to verify your email address.",
          "",
          result.verificationCode,
          "",
          "Keep this code private. If you did not request it, ignore this email.",
        ].join("\n"),
      );
      if (!sent)
        throw new AppError(503, "mail_failed", "Could not send the verification email. Try again later.");
    } catch (error) {
      await record("bundled.email_send_failed", "Could not send an email verification code", audit);
      throw error;
    }
    await record("bundled.email_sent", "Sent an email verification code", audit);
    return c.json({ sent: true });
  },
);

router.post(
  "/me/email/verify",
  bodyLimit({ maxSize: 1024 }),
  ownSession,
  ownLimit("verify-email", 8, 300),
  async (c) => {
    const { code } = await jsonBody(c, confirmation);
    if (config().READ_ONLY)
      throw new AppError(409, "read_only", "Email verification is unavailable in read-only mode.");
    const own = c.get("own");
    const audit = { actor: own.user, target: { type: "user", id: own.user.id } };
    try {
      const result = await emailAction(own, { action: "verifyEmail", code });
      if (!("verified" in result && result.verified)) throw unavailable();
    } catch (error) {
      await record("bundled.email_verify_failed", "Could not confirm email verification", audit);
      throw error;
    }
    await record("bundled.email_verified", "Verified the account email address", audit);
    return c.json({ verified: true });
  },
);

export default router;
