import { sql } from "drizzle-orm";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { config } from "../config";
import { q } from "../db/tx";
import { cookieName, secureCookies, sign, unsign } from "./session";

const name = () => cookieName("iam_account");
const lifetime = 30 * 24 * 60 * 60;
type Saved = { rememberedSubject: string; issuer: string; expires: number };

/** Only a browser preference. No session token, email address or access rights. */
export function rememberAccount(c: Context, subject: string) {
  const saved: Saved = {
    rememberedSubject: subject,
    issuer: config().oidcIssuer,
    expires: Date.now() + lifetime * 1000,
  };
  setCookie(c, name(), sign(saved), {
    path: "/",
    secure: secureCookies(),
    httpOnly: true,
    sameSite: "Lax",
    maxAge: lifetime,
  });
}

export function forgetAccount(c: Context) {
  deleteCookie(c, name(), { path: "/", secure: secureCookies() });
}

export async function rememberedAccount(c: Context) {
  if (!config().IAM_BUNDLED) return;
  const saved = unsign<Saved>(getCookie(c, name()));
  if (!saved?.rememberedSubject || saved.issuer !== config().oidcIssuer || !(saved.expires > Date.now()))
    return;
  // Use the current ZITADEL username, including after a switch from a generated name.
  const { rows } = await q().execute<{ subject: string; login: string; iam_access: boolean }>(
    sql`SELECT subject, login, iam_access FROM bundled_accounts WHERE subject=${saved.rememberedSubject}`,
  );
  return rows[0];
}
