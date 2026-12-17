import { config } from "../config";
import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { bodyLimit } from "hono/body-limit";
import { backchannel } from "../native/session";
import { logger } from "../logger";
import type { AppEnv } from "./env";
import {
  authorizationUrl,
  callbackUrl,
  completeSignIn,
  ProviderUnavailable,
  type SignInState,
} from "../auth/oidc";
import { userForClaims } from "../auth/claims";
import { activePolicy } from "../auth/policy";
import { atomic } from "../db/tx";
import { cookieName, secureCookies, sign, startSession, unsign } from "../auth/session";

/**
 * The sign-in's redirects: /oidc/authenticate/ sends the browser to the
 * provider, /oidc/callback/ comes back from it (the paths of the Django
 * version, so the provider's client needs no change). Failures land on the
 * sign-in page with a reason: `denied` (no active app user, or the sign-in
 * did not check out) or `unavailable` (the provider cannot be reached).
 */

/** The pending sign-ins (cookieName: `__Host-` on HTTPS, so on the whole site). */
const stateCookie = () => cookieName("iam_oidc");
const STATE_SECONDS = 600;
/** Sign-ins a browser may have open at once (several tabs). */
const MAX_STATES = 5;

type StoredState = SignInState & { expires: number; revision: string };

/** A path in this app to go to after sign-in; anything else becomes "/". */
export function safeNext(value: string | undefined | null): string {
  if (!value || value.length > 2000) return "/";
  const controls = [...value].some((character) => character.charCodeAt(0) < 32);
  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.startsWith("/\\") ||
    controls ||
    value.includes("\\")
  ) {
    return "/";
  }
  try {
    const url = new URL(value, "http://app.example.invalid");
    if (url.origin !== "http://app.example.invalid") return "/";
    const next = url.pathname + url.search + url.hash;
    // Normalizing can turn "/.//host" into "//host", which a browser reads as another site.
    return next.startsWith("//") || next.startsWith("/\\") ? "/" : next;
  } catch {
    return "/";
  }
}

function readStates(c: Context): StoredState[] {
  const states = unsign<StoredState[]>(getCookie(c, stateCookie())) ?? [];
  return Array.isArray(states) ? states.filter((state) => state && state.expires > Date.now()) : [];
}

function writeStates(c: Context, states: StoredState[]) {
  if (states.length === 0) {
    deleteCookie(c, stateCookie(), { path: "/", secure: secureCookies() });
    return;
  }
  setCookie(c, stateCookie(), sign(states), {
    httpOnly: true,
    secure: secureCookies(),
    sameSite: "Lax",
    path: "/",
    maxAge: STATE_SECONDS,
  });
}

const toSignIn = (c: Context, error: "denied" | "unavailable") => c.redirect(`/login?error=${error}`, 302);

export function signInRoutes() {
  const app = new Hono<AppEnv>();

  app.post("/api/auth/backchannel-logout", bodyLimit({ maxSize: 16384 }), backchannel);
  app.get("/oidc/authenticate/", async (c) => {
    try {
      const policy = await activePolicy();
      if (!policy) return toSignIn(c, "unavailable");
      const { url, state } = await authorizationUrl(
        safeNext(c.req.query("next")),
        c.req.query("reauth") === "1",
      );
      const states = [
        ...readStates(c),
        { ...state, revision: policy.id, expires: Date.now() + STATE_SECONDS * 1000 },
      ].slice(-MAX_STATES);
      writeStates(c, states);
      c.header("cache-control", "no-store");
      return c.redirect(url, 302);
    } catch (error) {
      logger.warn({ error: safeError(error) }, "sign-in configuration or provider unavailable");
      return toSignIn(c, "unavailable");
    }
  });

  app.get("/oidc/callback/", async (c) => {
    c.header("cache-control", "no-store");
    const states = readStates(c);
    const stateParam = c.req.query("state");
    const state = states.find((item) => item.state === stateParam);
    // Each state is used once.
    writeStates(
      c,
      states.filter((item) => item !== state),
    );
    if (!state || !state.revision || state.revision !== (await activePolicy())?.id || c.req.query("error"))
      return toSignIn(c, "denied");
    let signedIn: { claims: Record<string, unknown>; idToken: string };
    try {
      // The provider redirected to the callback URL of APP_URL; behind a
      // proxy the request's own URL may differ (scheme, host, port). The code
      // exchange must name the callback URL the sign-in started with.
      const current = new URL(callbackUrl());
      current.search = new URL(c.req.url).search;
      signedIn = await completeSignIn(current, state);
    } catch (error) {
      if (error instanceof ProviderUnavailable || isNetworkError(error)) {
        logger.warn({ error: safeError(error) }, "sign-in provider request failed");
        return toSignIn(c, "unavailable");
      }
      logger.warn({ error: safeError(error) }, "sign-in did not check out");
      return toSignIn(c, "denied");
    }
    const session = await atomic(async () => {
      const personal = config().IAM_BUNDLED && state.next === "/my-access";
      const verified = await userForClaims(signedIn.claims, state.revision, personal);
      if (!verified) return null;
      return startSession(c, verified.user, signedIn.idToken, verified, personal);
    });
    if (!session) return toSignIn(c, "denied");
    return c.redirect(state.next, 302);
  });

  return app;
}

/**
 * What the log may say about a failed sign-in: the kind of error and the
 * provider's error code or status, never its description or body, which can
 * quote tokens or personal data.
 */
function safeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { type: typeof error };
  const fields = error as Error & { code?: unknown; error?: unknown; status?: unknown };
  return {
    type: error.constructor.name,
    code: typeof fields.code === "string" ? fields.code : undefined,
    error: typeof fields.error === "string" && /^[a-z_]{1,64}$/.test(fields.error) ? fields.error : undefined,
    status: typeof fields.status === "number" ? fields.status : undefined,
  };
}

function isNetworkError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current.name === "TimeoutError" || current.message === "fetch failed") return true;
    current = current.cause;
  }
  return false;
}
