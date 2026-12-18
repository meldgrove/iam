import { assignments } from "../engine/access-groups";
import { createHash } from "node:crypto";
import { sql, eq } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";
import { z } from "zod";
import { ownPasskey } from "@iam/shared/api/access";
import { bundledSession, identifier, identityService, passkey } from "../auth/bundled";
import { cookieName, currentSession, personalProof } from "../auth/session";
import { activePolicy, lockBundledEditor } from "../auth/policy";
import { config } from "../config";
import { users, staffRevisions, sessions, ROLES, type User } from "../db/schema";
import { atomic, q } from "../db/tx";
import { record } from "../engine/audit";
import type { AppEnv } from "../http/env";
import { AppError, notFound, unauthorized } from "../core/errors";
import { idParam, jsonBody, requireRole } from "../http/middleware";
import { rateLimit } from "../http/rate-limit";

export const bundledStatus = new Hono<AppEnv>();
const access = z.object({
  issuer: z.string(),
  client_id: identifier,
  sub: identifier,
  sid: identifier.optional(),
});
bundledStatus.post("/:kind", bodyLimit({ maxSize: 4096 }), async (c) => {
  c.header("cache-control", "no-store");
  const { IAM_BUNDLED, oidcIssuer: issuer } = config();
  const kind = c.req.param("kind");
  if (!IAM_BUNDLED || !["roster", "status"].includes(kind)) throw notFound();
  const token = /^Bearer ([a-f0-9]{64})$/.exec(c.req.header("authorization") ?? "")?.[1];
  if (!token) return c.body(null, 403);
  const hash = createHash("sha256").update(token).digest("hex");
  const {
    rows: [client],
  } = await q().execute<{ app: string; client: string }>(
    sql`SELECT app,client FROM bundled_clients WHERE digest=${hash}`,
  );
  if (!client || (kind === "roster" && client.app !== "hub")) return c.body(null, 403);
  if (!(await activePolicy())) return c.body(null, 503);
  if (kind === "roster") {
    const { rows } = await q().execute<{ subject: string; revision: string }>(
      sql`${assignments()} AND a.app='hub'`,
    );
    return c.json({ issuer, subjects: Object.fromEntries(rows.map((r) => [r.subject, r.revision])) });
  }
  const data = access.safeParse(await c.req.json().catch(() => null));
  if (!data.success || data.data.issuer !== issuer || data.data.client_id !== client.client)
    return c.json({ active: false });
  const { sub, sid, client_id } = data.data;
  const {
    rows: [grant],
  } = await q().execute<{ revision: string; groups: string[] }>(
    sql`${assignments()} AND a.app=${client.app} AND a.subject=${sub}`,
  );
  if (!grant) return c.json({ active: false });
  try {
    if (sid !== undefined && !(await passkey(sub, sid))) return c.json({ active: false });
  } catch {
    return c.body(null, 503);
  }
  // Every recovery requires another superadmin, including ordinary accounts.
  return c.json({
    active: true,
    issuer,
    sub,
    client_id,
    groups: grant.groups ?? [],
    revision: grant.revision,
    protected: true,
  });
});

export const bundledAdmin = new Hono<AppEnv>();
const app = z.enum(["crm", "helpdesk", "event", "backup", "hub"]);
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("iam"), allow: z.boolean(), role: z.enum(ROLES) }),
  z.object({ action: z.enum(["enroll", "recover", "confirm"]) }),
  z.object({ action: z.literal("cancel"), revision: z.string().regex(/^[1-9]\d{0,18}$/) }),
  z.object({
    action: z.literal("access"),
    app,
    groups: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(100)
          .regex(/^[^,\s]+$/),
      )
      .max(50)
      .nullable(),
  }),
]);
const response = z.object({
  code: z
    .string()
    .regex(/^[\w-]{43}$/)
    .optional(),
  subject: identifier.optional(),
  login: z.string().max(512).optional(),
  confirmed: identifier.optional(),
  denied: z.string().optional(),
});
const refused = () =>
  new AppError(
    409,
    "identity",
    "Check the account, withdrawal and passkey status. Verify your passkey again before retrying.",
  );

/** The session that manages its own passkeys: staff, or "My access". */
type Own = { user: User; idToken: string; proof: string };
type SelfEnv = { Variables: AppEnv["Variables"] & { own: Own } };
const ownSession: MiddlewareHandler<SelfEnv> = async (c, next) => {
  if (!config().IAM_BUNDLED) throw notFound();
  const personal = !c.get("user");
  const session = await currentSession(c, personal);
  const cookie = getCookie(c, cookieName("iam_session"));
  if (!session || !cookie) throw unauthorized();
  c.set("own", { ...session, proof: personal ? personalProof(cookie) : cookie });
  await next();
};

export const bundledSelf = new Hono<AppEnv>();
bundledSelf.post(
  "/me/passkeys",
  ownSession,
  // Every request opens a registration at the provider. The limit leaves room
  // to add all ten passkeys in a row. Count by account: one person can hold
  // several sessions.
  rateLimit<SelfEnv>({
    name: "own-passkeys",
    limit: 20,
    windowSeconds: 60,
    keyOf: (c) => String(c.get("own").user.id),
  }),
  async (c) => {
    await jsonBody(c, z.strictObject({}));
    const { user: actor, idToken, proof } = c.get("own");
    const subject = actor.oidcSubject;
    const reauth = () => new AppError(403, "native_reauth", "Verify your passkey again.");
    if (!(await bundledSession(idToken, subject, true))) throw reauth();
    const result = response.parse(
      await identityService("/control/actions", { action: "add", session: proof, subject }).catch(() => {
        throw new AppError(503, "identity_unavailable", "Passkey setup is unavailable. Try again later.");
      }),
    );
    if (result.denied === "passkey") throw reauth();
    if (result.denied === "limit") throw new AppError(409, "passkey_limit", "You already have 10 passkeys.");
    if (result.denied || !result.code) throw refused();
    await record("bundled.add_passkey", "Issued a code for an additional passkey", {
      actor,
      target: { type: "user", id: actor.id },
    });
    return c.json({ code: result.code });
  },
);

const key = ownPasskey.shape.key;
const changeKey = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("rename"),
    key,
    label: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u),
  }),
  z.strictObject({ action: z.literal("challenge"), key }),
  z.strictObject({ action: z.literal("remove"), key, assertion: z.record(z.string(), z.unknown()) }),
]);
const manageLimit = rateLimit<SelfEnv>({
  name: "manage-passkeys",
  limit: 60,
  windowSeconds: 60,
  keyOf: (c) => String(c.get("own").user.id),
});
async function manageKey(
  { user: actor, proof, idToken }: Own,
  op: z.infer<typeof changeKey> | { action: "list" },
) {
  const subject = actor.oidcSubject;
  const reauth = () => new AppError(403, "native_reauth", "Verify your passkey again.");
  if (!(await bundledSession(idToken, subject, op.action === "rename"))) throw reauth();
  const audit = { actor, target: { type: "user", id: actor.id } };
  const answer = await identityService("/control/actions", { ...op, subject, session: proof }).catch(
    () => null,
  );
  const result = z
    .object({
      denied: z.string().optional(),
      keys: z.array(ownPasskey).optional(),
      options: z.record(z.string(), z.unknown()).optional(),
      saved: z.literal(true).optional(),
    })
    .safeParse(answer);
  if (op.action === "remove" || op.action === "rename") {
    if (result.success && result.data.saved) {
      if (op.action === "remove") await record("bundled.passkey_removed", "Removed a passkey", audit);
      else await record("bundled.passkey_renamed", "Renamed a passkey", audit);
      return { saved: true };
    }
    await record("bundled." + op.action + "_passkey_failed", "Could not confirm a passkey change", audit);
  }
  if (!result.success || result.data.denied === "service")
    throw new AppError(
      503,
      "identity_unavailable",
      "Could not check passkeys. Refresh the list and try again.",
    );
  if (result.data.denied === "passkey") throw reauth();
  if (result.data.denied === "spare")
    throw new AppError(409, "spare", "Set up another passkey before removing this one.");
  if (result.data.denied === "proof")
    throw new AppError(409, "proof", "Verify with a different passkey and try again.");
  if (op.action === "list" && result.data.keys) return result.data.keys;
  if (op.action === "challenge" && result.data.options) return result.data.options;
  throw refused();
}
bundledSelf.get("/me/passkeys", ownSession, manageLimit, async (c) =>
  c.json(await manageKey(c.get("own"), { action: "list" })),
);
bundledSelf.post("/me/passkeys/manage", bodyLimit({ maxSize: 24576 }), ownSession, manageLimit, async (c) =>
  c.json(await manageKey(c.get("own"), await jsonBody(c, changeKey))),
);

bundledAdmin.get("/:id", async (c) => {
  requireRole(c, "superadmin");
  if (!config().IAM_BUNDLED) throw notFound();
  const id = idParam(c);
  const { rows } = await q()
    .execute(sql`SELECT c.app, a.groups,(ma.app IS NOT NULL AND u.person_id IS NOT NULL) AS managed,(w.subject IS NOT NULL) AS "recoveryRequired", b.login,b.subject, w.pending, h.revision::text AS recovery,
 NOT EXISTS(SELECT FROM iam_user u JOIN iam_staff_revision r ON r.active
   WHERE u.id=b.user_id AND u.last_login>=r.created_at) AS onboarding
 FROM (VALUES(1)) AS base(n) LEFT JOIN bundled_clients c ON true LEFT JOIN bundled_accounts b ON b.user_id=${id}
 LEFT JOIN iam_user u ON u.id=b.user_id LEFT JOIN iam_managed_app ma ON ma.app=c.app LEFT JOIN bundled_assignments a ON a.app=c.app AND a.subject=b.subject
 LEFT JOIN bundled_revocations w ON w.subject=b.subject
 LEFT JOIN bundled_open_recoveries h ON h.subject=b.subject ORDER BY c.app`);
  return c.json(rows);
});

bundledAdmin.post("/:id", async (c) => {
  const actor = requireRole(c, "superadmin");
  if (!config().IAM_BUNDLED) throw notFound();
  const id = idParam(c);
  const op = await jsonBody(c, input);
  const [user] = await q().select().from(users).where(eq(users.id, id));
  if (!user) throw notFound();
  const subject = user.oidcSubject;
  if (op.action === "iam") {
    if (!subject || actor.id === id) throw refused();
    await atomic(async () => {
      await lockBundledEditor(actor, id);
      const [target] = await q().select().from(users).where(eq(users.id, id));
      if (
        !target ||
        (op.allow && !target.isActive) ||
        target.oidcSubject !== subject ||
        target.role !== op.role
      )
        throw refused();
      const changed = await q().execute(sql`UPDATE bundled_accounts SET iam_access=${op.allow}
        WHERE user_id=${id} AND subject=${subject}
        AND NOT EXISTS (SELECT FROM bundled_reserve WHERE actor=${id} OR (recipient=${id} AND closed IS NULL))`);
      if (changed.rowCount !== 1) throw refused();
      if (!op.allow) await q().delete(sessions).where(eq(sessions.userId, id));
      await record("bundled.iam", op.allow ? "Approved IAM access" : "Withdrew IAM access", {
        actor,
        target: { type: "user", id },
        details: { role: op.role, allow: op.allow },
      });
    });
    return c.json({ saved: true });
  }
  if (op.action === "access") {
    if (!subject || !user.isActive) throw refused();
    await atomic(async () => {
      await lockBundledEditor(actor, id);
      const [target] = await q().select().from(users).where(eq(users.id, id));
      if (!target?.isActive || target.oidcSubject !== subject) throw refused();
      if (
        target.personId &&
        (await q().execute(sql`SELECT FROM iam_managed_app WHERE app=${op.app}`)).rowCount
      ) {
        if (
          op.groups?.length !== 0 ||
          !(await q().execute(sql`SELECT FROM bundled_revocations WHERE subject=${subject}`)).rowCount
        )
          throw new AppError(409, "policy", "Manage this app through access groups.");
      }
      const registered = await q().execute(sql`SELECT FROM bundled_clients WHERE app=${op.app}`);
      if (!registered.rowCount) throw refused();
      await q().execute(sql`DELETE FROM bundled_assignments WHERE subject=${subject} AND app=${op.app}`);
      if (op.groups)
        await q().execute(
          sql`INSERT INTO bundled_assignments(subject,app,groups) VALUES (${subject},${op.app},${sql.param([...new Set(op.groups)])}::text[])`,
        );
      await record("bundled.access", "Changed bundled sign-in access", {
        actor,
        target: { type: "user", id },
        details: { app: op.app, groups: op.groups },
      });
    });
    return c.json({ saved: true });
  }
  if (id === actor.id || (op.action === "enroll" ? !user.isActive : user.isActive || !subject))
    throw refused();
  const session = getCookie(c, cookieName("iam_session"));
  if (!session) throw refused();
  if (op.action === "cancel") {
    const hash = createHash("sha256").update(session).digest("hex");
    await atomic(async () => {
      const { oidcIssuer, OIDC_CLIENT_ID } = config();
      const { rows } = await q().execute(sql`SELECT bundled_cancel(
        ${oidcIssuer}, ${OIDC_CLIENT_ID}, ${hash}, ${subject}, ${actor.id}, ${id}, ${op.revision}
      ) AS cancelled`);
      if (rows[0]?.cancelled !== true) throw refused();
      await record("bundled.cancel", "Cancelled passkey recovery and queued withdrawal", {
        actor,
        target: { type: "user", id },
      });
    });
    return c.json({ cancelled: true });
  }
  // The credential service changes the account at the provider before it
  // answers: a recovery removes the old passkeys first. When no result
  // reaches IAM, the log still shows who tried.
  const failed = (reason: string) =>
    record("bundled." + op.action + "_failed", "Passkey operation without a result: " + op.action, {
      actor,
      target: { type: "user", id },
      details: { reason: reason.slice(0, 40) },
    });
  const answer = response.safeParse(
    await identityService("/control/actions", { action: op.action, session, userId: id, subject }).catch(
      () => null,
    ),
  );
  if (!answer.success) {
    await failed("unavailable");
    throw new AppError(
      503,
      "identity_unavailable",
      "Could not verify the result. Check the account before retrying with a fresh passkey sign-in.",
    );
  }
  const result = answer.data;
  if (result.denied || (op.action === "confirm" ? !result.confirmed : !result.code)) {
    await failed(result.denied ?? "incomplete");
    throw refused();
  }
  const linked = atomic(async () => {
    const [active] = await q()
      .select()
      .from(staffRevisions)
      .where(eq(staffRevisions.active, true))
      .for("update");
    const [target] = await q().select().from(users).where(eq(users.id, id)).for("update");
    if (
      !active?.policy.bundled ||
      !target ||
      target.email !== user.email ||
      target.isActive !== user.isActive ||
      target.oidcSubject !== subject
    )
      throw refused();
    if (!subject) {
      const { subject: sub, login } = result;
      if (!sub || login !== target.email) throw refused();
      const consumed = await q().execute(sql`DELETE FROM bundled_provisions
        WHERE user_id=${id} AND subject=${sub} AND email=${target.email}`);
      if (consumed.rowCount !== 1) throw refused();
      await q().update(users).set({ oidcSubject: sub }).where(eq(users.id, id));
      await q()
        .update(staffRevisions)
        .set({ links: [...active.links, { userId: id, subject: sub, role: target.role }] })
        .where(eq(staffRevisions.id, active.id));
      await q().execute(
        sql`INSERT INTO bundled_accounts(user_id,subject,login) VALUES (${id},${sub},${login})`,
      );
    } else if (op.action === "confirm") {
      await q().update(users).set({ isActive: true }).where(eq(users.id, id));
    }
    await record("bundled." + op.action, "Passkey operation: " + op.action, {
      actor,
      target: { type: "user", id },
    });
  });
  await linked.catch(async (error: unknown) => {
    await failed("changed").catch(() => undefined);
    throw error;
  });
  return c.json({ code: result.code, login: result.login, confirmed: !!result.confirmed });
});
