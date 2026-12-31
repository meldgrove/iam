import type { Context } from "hono";
import { createRemoteJWKSet, decodeJwt, jwtVerify } from "jose";
import { and, eq, inArray, lt } from "drizzle-orm";
import { z } from "zod";
import { bundledClaims, bundledSession } from "../auth/bundled";
import { currentSession } from "../auth/session";
import { decrypt } from "../core/crypto";
import { SIGNING_ALGORITHMS } from "../core/signing";
import { config } from "../config";
import { atomic, q } from "../db/tx";
import { nativeArtifacts, sessions, users } from "../db/schema";
import { digest, nativeAccount } from "./directory";

const claims = z.object({
  sub: z.string().min(1),
  sid: z.string().min(1),
  mg_rev: z.string().min(1),
  auth_time: z.int(),
  iss: z.string(),
  aud: z.string(),
});

export function nativeHint(encrypted: string) {
  try {
    return decrypt(encrypted);
  } catch {
    return "";
  }
}

// Only for ID tokens previously verified at the authorization code exchange.
function stored(token: string) {
  try {
    const c = claims.parse(decodeJwt(token));
    if (c.iss === config().oidcIssuer && c.aud === config().OIDC_CLIENT_ID) return c;
  } catch {
    /* An older installation may have stored a different token. */
  }
  return null;
}
const recent = new Map<string, number>();
export async function activeNativeSession(idToken: string, userSub: string | null) {
  const data = stored(idToken);
  const { oidcIssuer, OIDC_CLIENT_ID: client_id, OIDC_CLIENT_SECRET: client_secret } = config();
  const now = Date.now();
  if (
    !data ||
    data.sub !== userSub ||
    data.auth_time * 1000 > now + 30000 ||
    (data.auth_time + 43200) * 1000 <= now
  )
    return false;
  const account = await nativeAccount(data.sub, client_id);
  if (!account || account.revision !== data.mg_rev) return false;
  if ((recent.get(data.sid) ?? 0) > now) return true;
  try {
    const result = await fetch(oidcIssuer + "/native/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(3500),
      body: JSON.stringify({ client_id, client_secret, sub: data.sub, sid: data.sid }),
    });
    if (!result.ok) return false;
    const check = z
      .object({ active: z.literal(true), sub: z.literal(data.sub), revision: z.literal(account.revision) })
      .safeParse(await result.json());
    if (!check.success) return false;
    if (recent.size >= 10000) recent.clear();
    recent.set(data.sid, now + 300000);
    return true;
  } catch {
    return false;
  }
}

export async function freshNativeSession(c: Context) {
  const session = await currentSession(c);
  if (config().IAM_BUNDLED)
    return !!session && bundledSession(session.idToken, session.user.oidcSubject, true);
  const data = session && stored(session.idToken);
  return !!data && data.auth_time * 1000 > Date.now() - 300_000;
}

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
export async function backchannel(c: Context) {
  const settings = config();
  if (!settings.IAM_NATIVE && !settings.IAM_BUNDLED) return c.body(null, 404);
  c.header("Cache-Control", "no-store");
  if (!c.req.header("content-type")?.startsWith("application/x-www-form-urlencoded"))
    return c.body(null, 400);
  try {
    const fields = new URLSearchParams(await c.req.text()).getAll("logout_token");
    const token = fields[0];
    if (!token || fields.length !== 1) return c.body(null, 400);
    jwks ??= createRemoteJWKSet(
      new URL(settings.IAM_BUNDLED ? "/oauth/v2/keys" : "/jwks", settings.oidcIssuer),
    );
    const { payload, protectedHeader } = await jwtVerify(token, jwks, {
      issuer: settings.oidcIssuer,
      audience: settings.OIDC_CLIENT_ID,
      algorithms: SIGNING_ALGORITHMS,
      ...(!settings.IAM_BUNDLED && { typ: "logout+jwt" }),
      maxTokenAge: "2 minutes",
      clockTolerance: 5,
    });
    const data = z
      .object({
        sub: z.string().min(1),
        jti: z.string().min(1),
        sid: z.string().min(1).optional(),
        nonce: z.never().optional(),
        exp: z.int(),
        events: z.object({ "http://schemas.openid.net/event/backchannel-logout": z.strictObject({}) }),
      })
      .parse(payload);
    if (
      settings.IAM_BUNDLED &&
      (!/^\d{1,32}$/.test(data.sid ?? "") ||
        !/^\d{1,32}$/.test(data.sub) ||
        data.jti.length > 255 ||
        (protectedHeader.typ !== undefined && !["JWT", "logout+jwt"].includes(protectedHeader.typ)))
    )
      return c.body(null, 400);
    // A replay must not destroy sessions opened after an earlier notification.
    await atomic(async () => {
      if (settings.IAM_BUNDLED)
        await q()
          .delete(nativeArtifacts)
          .where(and(eq(nativeArtifacts.model, "LogoutReplay"), lt(nativeArtifacts.expiresAt, new Date())));
      const [accepted] = await q()
        .insert(nativeArtifacts)
        .values({
          model: "LogoutReplay",
          id: digest(data.jti),
          payload: "",
          expiresAt: new Date(Date.now() + 300000),
        })
        .onConflictDoNothing()
        .returning({ id: nativeArtifacts.id });
      if (!accepted) return;
      const rows = await q()
        .select({ id: sessions.id, token: sessions.idToken })
        .from(sessions)
        .innerJoin(users, eq(users.id, sessions.userId))
        .where(eq(users.oidcSubject, data.sub));
      const ids = rows
        .filter((row) => {
          const verified = settings.IAM_BUNDLED ? bundledClaims(row.token) : stored(nativeHint(row.token));
          if (!verified || data.sub !== verified.sub || (data.sid && data.sid !== verified.sid)) return false;
          recent.delete(verified.sid);
          return true;
        })
        .map((row) => row.id);
      if (ids.length) await q().delete(sessions).where(inArray(sessions.id, ids));
    });
    return c.body(null, 200);
  } catch {
    return c.body(null, 400);
  }
}
