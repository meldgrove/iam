import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, gt, lt, or, sql } from "drizzle-orm";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { config } from "../config";
import { sessions, users, type User } from "../db/schema";
import { getDb } from "../db/client";
import { atomic, q } from "../db/tx";
import { decrypt, encrypt } from "../core/crypto";
import { activeNativeSession, nativeHint } from "../native/session";
import { bundledClaims, bundledSession } from "./bundled";
import { AppError } from "../core/errors";
import { activePolicy, devLoginEnabled, iamAccess } from "./policy";

/**
 * Browser sessions. The cookie holds a random token; the database keeps its
 * SHA-256 with the user and the expiry. The shortest of SESSION_HOURS, the
 * token lifetime and the staff freshness limit wins. Activity cannot extend it. A session counts only while its user is
 * active.
 */

/**
 * The cookie's name. On HTTPS with the `__Host-` prefix: the browser then
 * takes it only from this host itself, never from a sibling subdomain.
 */
export function cookieName(name: string): string {
  return secureCookies() ? `__Host-${name}` : name;
}

const sessionCookie = () => cookieName("iam_session");

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

// A personal cookie must not be usable as an approval credential, including
// by an earlier release or the bundled recovery service.
// The credential service can verify this proof against the stored digest
// without receiving AUTH_SECRET. Only the add-passkey action accepts it.
export function personalProof(token: string) {
  return (
    "my-access:" +
    createHmac("sha256", config().AUTH_SECRET)
      .update("my-access:" + token)
      .digest("hex")
  );
}
const personalHash = (token: string) => hash(personalProof(token));
function sessionId(token: string, includePersonal: boolean) {
  const staff = and(eq(sessions.id, hash(token)), eq(sessions.personal, false));
  return includePersonal
    ? or(staff, and(eq(sessions.id, personalHash(token)), eq(sessions.personal, true)))
    : staff;
}

/**
 * The ID token as the session's row keeps it: encrypted, because it holds the
 * person's name and email and is a valid token of the provider. The bundled
 * sign-in keeps it readable: its recovery reads the claims of the approving
 * session in SQL (bundled/recovery.sql, bundled/directory.sql).
 */
function storedToken(idToken: string): string {
  return config().IAM_BUNDLED ? idToken : encrypt(idToken);
}

/** The ID token of a session's row; empty when no key can read it. */
function readToken(stored: string): string {
  if (config().IAM_NATIVE) return nativeHint(stored);
  // A JWT has dots, an encrypted value has none: sessions from before external
  // providers' tokens were encrypted keep their sign-out until they expire.
  if (config().IAM_BUNDLED || stored.includes(".")) return stored;
  try {
    return decrypt(stored);
  } catch {
    return "";
  }
}

export function secureCookies(): boolean {
  return config().APP_URL.startsWith("https://");
}

/**
 * Starts a session for the user and sets its cookie; null when the user was
 * turned off meanwhile. The user's row is locked while the session is
 * written, so a user turned off at the same time loses it with the others.
 */
export async function startSession(
  c: Context,
  user: Pick<User, "id">,
  idToken = "",
  verification?: { revision: string; expiresAt: Date },
  personal = false,
): Promise<Date | null> {
  const token = randomBytes(32).toString("base64url");
  if (!verification && !(await devLoginEnabled())) return null;
  const expiresAt = new Date(
    Math.min(
      Date.now() + config().SESSION_HOURS * 3600 * 1000,
      verification?.expiresAt.getTime() ?? Infinity,
    ),
  );
  // A new sign-in replaces the session the browser had.
  await endSession(c);
  const started = await atomic(async () => {
    const tx = q();
    const [active] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, user.id), eq(users.isActive, true), iamAccess(personal)))
      // Not "share": two sign-ins of one user would both hold it, then
      // deadlock on last_login. This one waits for the other, and for a
      // deactivation, before writing its session.
      .for("no key update");
    if (!active) return false;
    await tx.insert(sessions).values({
      id: personal ? personalHash(token) : hash(token),
      userId: user.id,
      expiresAt,
      idToken: storedToken(idToken),
      staffRevision: verification?.revision,
      personal,
    });
    // The same time in both: a later last_login comes from the Django
    // version after a rollback (endSessionsBeforeDjangoSignIns).
    const signedInAt = new Date();
    await tx
      .update(users)
      .set({ lastLogin: signedInAt, lastSessionAt: signedInAt })
      .where(eq(users.id, user.id));
    return true;
  });
  if (!started) return null;
  await q().delete(sessions).where(lt(sessions.expiresAt, new Date()));
  setCookie(c, sessionCookie(), token, {
    httpOnly: true,
    secure: secureCookies(),
    sameSite: "Lax",
    path: "/",
    expires: expiresAt,
  });
  return expiresAt;
}

/** The signed-in user of the request and the provider's ID token of the session, or null. */
export async function currentSession(
  c: Context,
  personal = false,
): Promise<{ user: User; idToken: string } | null> {
  const token = getCookie(c, sessionCookie());
  if (!token || token.length > 200) return null;
  const [row] = await getDb()
    .select({ user: users, idToken: sessions.idToken, revision: sessions.staffRevision })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        sessionId(token, personal),
        gt(sessions.expiresAt, new Date()),
        eq(users.isActive, true),
        iamAccess(personal),
      ),
    );
  if (!row) return null;
  row.idToken = readToken(row.idToken);
  if (config().IAM_NATIVE) {
    if (!(await activeNativeSession(row.idToken, row.user.oidcSubject))) return null;
  }
  if (config().IAM_BUNDLED) {
    if (!(await bundledSession(row.idToken, row.user.oidcSubject))) return null;
    const claims = bundledClaims(row.idToken);
    if (!claims) return null;
    const {
      rows: [reserve],
    } = await q().execute<{ recipient: number; valid: boolean }>(sql`
     SELECT recipient,(subject=${claims.sub} AND opened < to_timestamp(${claims.auth_time})
        AND closed IS NULL AND expires>clock_timestamp() AND EXISTS (
          SELECT FROM bundled_staff s WHERE s.id=recipient AND s.subject=target)) as valid
     FROM bundled_reserve WHERE actor=${row.user.id}`);
    if (reserve) {
      if (!reserve.valid || row.user.role !== "superadmin") return null;
      const path = c.req.path;
      const safe =
        c.req.method === "GET" &&
        [
          "/api/v1/me",
          "/api/v1/auth-config",
          "/api/v1/users/options",
          "/api/v1/users/" + reserve.recipient,
          "/api/v1/admin/bundled/" + reserve.recipient,
        ].includes(path);
      const change =
        c.req.method === "POST" &&
        (path === "/api/v1/auth/logout" ||
          (path === "/api/v1/admin/bundled/" + reserve.recipient &&
            ["recover", "confirm"].includes((await c.req.json().catch(() => null))?.action)));
      if (!safe && !change)
        throw new AppError(
          403,
          "emergency",
          "This emergency session can only recover the designated account.",
        );
      c.set("reserve", true);
    }
  }
  if (!row.revision) return !row.idToken && (await devLoginEnabled()) ? row : null;
  const active = await activePolicy();
  if (active?.id !== row.revision) return null;
  if (
    active.policy.mode === "groups" &&
    (!row.user.directoryExpiresAt || row.user.directoryExpiresAt <= new Date())
  )
    return null;
  return row;
}

/** Ends the request's session; returns the provider's ID token it had. */
export async function endSession(c: Context): Promise<string> {
  const token = getCookie(c, sessionCookie());
  deleteCookie(c, sessionCookie(), { path: "/", secure: secureCookies() });
  if (!token || token.length > 200) return "";
  const [row] = await q()
    .delete(sessions)
    .where(sessionId(token, true))
    .returning({ idToken: sessions.idToken, revision: sessions.staffRevision });
  // When the provider changes, never send a previous issuer's ID token
  // to the current provider as a sign-out hint.
  if (!row?.revision || row.revision !== (await activePolicy())?.id) return "";
  return readToken(row.idToken);
}

// -- signed values (the sign-in's state cookie) ------------------------------------

function signature(value: string): string {
  return createHmac("sha256", `iam-signed:${config().AUTH_SECRET}`).update(value).digest("base64url");
}

export function sign(data: unknown): string {
  const value = Buffer.from(JSON.stringify(data)).toString("base64url");
  return `${value}.${signature(value)}`;
}

export function unsign<T>(signed: string | undefined): T | null {
  if (!signed) return null;
  const dot = signed.lastIndexOf(".");
  if (dot <= 0) return null;
  const value = signed.slice(0, dot);
  const given = Buffer.from(signed.slice(dot + 1));
  const expected = Buffer.from(signature(value));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}
