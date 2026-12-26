import { Hono } from "hono";
import { and, asc, eq, sql } from "drizzle-orm";
import { devLoginSchema, type AuthConfig, type Me } from "@iam/shared/api/iam";
import { ROLE_LABELS } from "@iam/shared/labels";
import { config } from "../config";
import { identityRequests, jobs, tasks, users } from "../db/schema";
import { q } from "../db/tx";
import type { AppEnv } from "../http/env";
import { hasRole, jsonBody, requireRole } from "../http/middleware";
import { notFound } from "../core/errors";
import { accountUrl, providerLogoutUrl } from "../auth/oidc";
import { activePolicy, devLoginEnabled } from "../auth/policy";
import { currentSession, endSession, startSession } from "../auth/session";
import { forgetAccount, rememberedAccount } from "../auth/remembered-account";
import { loadSettings } from "../engine/settings";
import { countOf } from "./rows";

const router = new Hono<AppEnv>();

router.get("/auth-config", async (c) => {
  const settings = config();
  const body: AuthConfig = {
    appName: "Meldgrove IAM",
    ...(settings.IAM_BUNDLED ? { myAccess: true, rememberedLogin: (await rememberedAccount(c))?.login } : {}),
    // A personal session can return only to My access. It cannot enter the staff app.
    signedIn:
      c.get("user") !== null ||
      (settings.IAM_BUNDLED && c.req.query("personal") === "1" && !!(await currentSession(c, true))),
    providerName: settings.oidcProviderName,
    oidcEnabled: Boolean(await activePolicy()),
    devLogin: await devLoginEnabled(),
  };
  return c.json(body);
});

router.post("/auth/forget-account", (c) => {
  if (!config().IAM_BUNDLED) throw notFound();
  forgetAccount(c);
  return c.json({ ok: true });
});

router.get("/me", async (c) => {
  const user = requireRole(c, "viewer");
  const settings = config();
  const body: Me = {
    ...(settings.IAM_BUNDLED ? { bundledIssuer: settings.oidcIssuer } : {}),
    ...(settings.IAM_NATIVE ? { nativeSignIn: true } : {}),
    ...(user.personId && !settings.IAM_NATIVE ? { myAccess: true } : {}),
    id: user.id,
    email: user.email,
    name: user.displayName || user.email,
    role: user.role,
    isAdmin: hasRole(user, "admin"),
    isApprover: hasRole(user, "approver"),
    organizationName: (await loadSettings()).organizationName,
    accountUrl: accountUrl(),
    // The update button (docs/updates.md): superadmins only, off without an updater.
    updatesButton: hasRole(user, "superadmin") && Boolean(settings.UPDATER_URL),
    readOnly: settings.READ_ONLY,
    version: settings.APP_VERSION ?? "",
    counts: {
      openTasks: await countOf(tasks, eq(tasks.status, "open")),
      failedJobs: await countOf(jobs, eq(jobs.status, "failed")),
      heldJobs: await countOf(jobs, eq(jobs.status, "held")),
      openRequests: await countOf(identityRequests, eq(identityRequests.status, "open")),
    },
  };
  return c.json(body);
});

/** Signs out here, and tells the browser where to go: the provider's sign-out, or the sign-in page. */
router.post("/auth/logout", async (c) => {
  const idToken = await endSession(c);
  if (idToken && config().IAM_NATIVE)
    return c.json({
      redirect: config().oidcIssuer + "/session/end",
      idToken,
      postLogout: config().APP_URL + "/login/",
    });
  return c.json({ redirect: idToken ? await providerLogoutUrl(idToken) : config().APP_URL + "/login/" });
});

/** Development only (DEV_LOGIN=1 with NODE_ENV=development): sign in as an existing app user. */
router.get("/auth/dev-users", async (c) => {
  if (!(await devLoginEnabled())) throw notFound();
  const rows = await q().select().from(users).where(eq(users.isActive, true)).orderBy(asc(users.email));
  return c.json(rows.map((user) => ({ email: user.email, role: ROLE_LABELS[user.role] })));
});

router.post("/auth/dev-login", async (c) => {
  if (!(await devLoginEnabled())) throw notFound();
  const { email } = await jsonBody(c, devLoginSchema);
  const [user] = await q()
    .select()
    .from(users)
    .where(and(sql`lower(${users.email}) = lower(${email})`, eq(users.isActive, true)))
    .limit(1);
  if (!user) throw notFound("No active app user has this address.");
  if (!(await startSession(c, user))) throw notFound("No active app user has this address.");
  return c.json({ ok: true });
});

export default router;
