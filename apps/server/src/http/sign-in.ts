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
import { userForSignIn } from "../auth/claims";
import { activePolicy } from "../auth/policy";
import { atomic } from "../db/tx";
import { cookieName, currentSession, secureCookies, sign, startSession, unsign } from "../auth/session";
import { rememberAccount, rememberedAccount } from "../auth/remembered-account";
import { sameOrigin } from "./middleware";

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

type StoredState = SignInState & {
  expires: number;
  revision: string;
  silent?: boolean;
  remember?: boolean;
  selectedSubject?: string;
};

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
  app.on(["GET", "POST"], "/oidc/authenticate/", sameOrigin, async (c) => {
    try {
      const policy = await activePolicy();
      if (!policy) return toSignIn(c, "unavailable");
      // Only a same-origin form may opt in or choose an account. A link from
      // elsewhere must never cause the browser to remember a sign-in.
      const choice = policy.policy.bundled && c.req.method === "POST" ? c.req.query("account") : undefined;
      const reauth = c.req.query("reauth") === "1";
      const silent = c.req.method === "GET" && !reauth && c.req.query("silent") === "1";
      const next = safeNext(c.req.query("next"));
      let selected;
      if (choice === "continue") selected = await rememberedAccount(c);
      else if (reauth && c.req.header("sec-fetch-site") === "same-origin") {
        const saved = await rememberedAccount(c);
        if (saved && (await currentSession(c, true))?.user.oidcSubject === saved.subject) selected = saved;
      }
      const { url, state } = await authorizationUrl(
        selected && !selected.iam_access && next === "/" ? "/my-access" : next,
        reauth || choice === "continue" || choice === "other",
        selected?.login,
        silent,
      );
      const states = [
        ...readStates(c),
        {
          ...state,
          silent,
          revision: policy.id,
          expires: Date.now() + STATE_SECONDS * 1000,
          ...(choice === "remember" && { remember: true }),
          selectedSubject: selected?.subject,
        },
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
    if (!state || !state.revision || state.revision !== (await activePolicy())?.id)
      return toSignIn(c, "denied");
    const error = c.req.query("error");
    const checked = "/login?" + new URLSearchParams({ next: state.next });
    if (error) {
      if (
        state.silent &&
        ["login_required", "interaction_required", "account_selection_required", "consent_required"].includes(
          error,
        )
      )
        return c.redirect(checked, 302);
      return toSignIn(
        c,
        error === "temporarily_unavailable" || error === "server_error" ? "unavailable" : "denied",
      );
    }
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
    if (state.selectedSubject && signedIn.claims.sub !== state.selectedSubject) return toSignIn(c, "denied");
    const session = await atomic(async () => {
      const verified = await userForSignIn(signedIn.claims, state.revision, state.next === "/my-access");
      if (!verified) return null;
      return startSession(c, verified.user, signedIn.idToken, verified, verified.personal);
    });
    if (!session) return toSignIn(c, "denied");
    if (state.remember && typeof signedIn.claims.sub === "string") rememberAccount(c, signedIn.claims.sub);
    return c.redirect(state.silent ? checked : state.next, 302);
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
