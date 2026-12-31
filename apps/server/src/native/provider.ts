import { Provider, type Session } from "oidc-provider";
import { config } from "../config";
import { logger } from "../logger";
import { derive, signingKeys } from "./crypto";
import { nativeAccount } from "./directory";
import { retrySignOut, watchAccess } from "./notifications";
import { logoutPage, notice } from "./page";
import { registration, Store } from "./store";

// sidFor() can add an empty authorization for a missing client. At sign-out
// the provider would send that client a subject-wide event without a sid.
export function matchesLogoutSession(
  session: Session | undefined,
  client: string,
  hint: { sub?: unknown; sid?: unknown },
) {
  return !!hint.sid && hint.sub === session?.accountId && hint.sid === session?.authorizations?.[client]?.sid;
}

/** How long a sign-in in progress may take, in seconds. */
const INTERACTION_SECONDS = 600;
/** How many sign-ins in progress one browser keeps. */
const FLOW_LIMIT = 20;

/**
 * Security: the name of the cookie that ties a sign-in in progress to the
 * browser that started it. The provider's own cookies for this are bound to a
 * path, so they cannot carry the __Host- prefix, and a site on a sibling
 * subdomain can plant them in another browser: that person would then sign in
 * for the attacker's request, or be signed in as the attacker. Only this host
 * can set a __Host- cookie, so the login service takes a sign-in only together
 * with this one (login.ts).
 */
export function flowCookie(uid: string): string {
  return (config().oidcIssuer.startsWith("https:") ? "__Host-mg_flow." : "mg_flow.") + uid;
}

/** The library's errors about a signing key carry the key as their cause. */
function withoutCause(...options: ConstructorParameters<typeof Provider>) {
  try {
    return new Provider(...options);
  } catch (error) {
    // eslint-disable-next-line preserve-caught-error -- the cause can hold the key
    throw new Error(error instanceof Error ? error.message : "The sign-in provider cannot start");
  }
}

export function createProvider() {
  const settings = config();
  const issuer = settings.oidcIssuer;
  const secure = issuer.startsWith("https:");
  const provider = withoutCause(issuer, {
    adapter: Store,
    enableHttpPostMethods: true,
    jwks: { keys: signingKeys() },
    cookies: {
      keys: [derive("oidc-cookies").toString("base64url")],
      names: {
        session: secure ? "__Host-mg_session" : "mg_session",
        interaction: "mg_interaction",
        resume: "mg_resume",
      },
      long: { secure, signed: true, httpOnly: true, sameSite: secure ? "none" : "lax", path: "/" },
      short: { secure, signed: true, httpOnly: true, sameSite: "lax" },
    },
    responseTypes: ["code"],
    clientAuthMethods: ["client_secret_post"],
    scopes: ["openid", "profile", "email", "groups"],
    claims: {
      openid: ["sub"],
      profile: ["name"],
      email: ["email"],
      groups: ["groups", "mg_rev", "mg_protected"],
    },
    conformIdTokenClaims: false,
    pkce: { required: () => true },
    ttl: {
      Session: 43200,
      Grant: 43200,
      Interaction: INTERACTION_SECONDS,
      AuthorizationCode: 60,
      IdToken: 43200,
      AccessToken: 300,
    },
    features: {
      devInteractions: { enabled: false },
      backchannelLogout: { enabled: true },
      revocation: { enabled: true },
      pushedAuthorizationRequests: { enabled: false },
      requestObjects: { enabled: false },
      rpInitiatedLogout: {
        enabled: true,
        logoutSource(ctx, form) {
          const hint = ctx.oidc.entities.IdTokenHint?.payload;
          const client = ctx.oidc.client;
          const confirmed =
            !!hint &&
            !!client &&
            matchesLogoutSession(ctx.oidc.session, client.clientId, hint) &&
            ctx.method === "POST" &&
            ctx.get("origin") === new URL(client.redirectUris![0]!).origin;
          const redirect = ctx.oidc.params?.post_logout_redirect_uri;
          ctx.body = logoutPage(
            ctx.res,
            form,
            confirmed,
            ctx.acceptsLanguages("en", "de") === "de",
            typeof redirect === "string" ? new URL(redirect).origin : "",
          );
        },
        postLogoutSuccessSource(ctx) {
          ctx.body = notice(ctx.res, "Signed out", "This browser has been signed out.");
        },
      },
    },
    // Allow the local test apps to receive signed logout events. Keep the
    // provider's network safeguards in production and for all other requests.
    fetch(input, init) {
      const url = new URL(input instanceof Request ? input.url : input);
      if (
        settings.isDevelopment &&
        (["localhost", "127.0.0.1"].includes(url.hostname) || url.hostname.endsWith(".localhost"))
      ) {
        return fetch(input, {
          method: init?.method,
          headers: init?.headers,
          body: init?.body,
          signal: init?.signal,
          redirect: "error",
        });
      }
      return fetch(input, init);
    },
    // A first visit normally goes through login.ts for automatic consent.
    // prompt=none cannot open that interaction. Apply the same scope check
    // here, after findAccount has admitted this person to this client.
    async loadExistingGrant({ oidc }) {
      if (!oidc.client || !oidc.session) return;
      const id = oidc.client.clientId;
      const saved = oidc.result?.consent?.grantId ?? oidc.session.grantIdFor(id);
      if (saved) return oidc.provider.Grant.find(saved);
      const sub = oidc.account?.accountId;
      if (!sub || oidc.params?.prompt !== "none") return;
      const client = await registration(id);
      const scopes = [...oidc.requestParamScopes];
      if (!client || !scopes.every((scope) => client.scopes.includes(scope))) return;
      const grant = new oidc.provider.Grant({ clientId: id, accountId: sub });
      grant.addOIDCScope(scopes.join(" "));
      await grant.save();
      return grant;
    },
    interactions: {
      url(ctx, interaction) {
        const options = { secure, httpOnly: true, sameSite: "lax", path: "/", signed: false } as const;
        // Security: a page that keeps starting sign-ins in a visitor's browser must not fill
        // it with cookies until it drops other ones of this site or a proxy refuses the
        // request header. A browser sends its oldest cookies first: those are given up.
        const open = ctx
          .get("cookie")
          .split(";")
          .map((pair) => pair.split("=")[0]!.trim())
          .filter((name) => name.startsWith(flowCookie("")));
        for (const name of open.slice(0, Math.max(0, open.length + 1 - FLOW_LIMIT)))
          ctx.cookies.set(name, null, options);
        // Set where the sign-in starts, in the answer to the browser that asked for it.
        ctx.cookies.set(flowCookie(interaction.uid), "1", {
          ...options,
          maxAge: INTERACTION_SECONDS * 1000,
        });
        return "/interaction/" + interaction.uid;
      },
    },
    renderError(ctx) {
      ctx.body = notice(ctx.res, "Sign-in unavailable", "Return to the app and start again.");
    },
    async findAccount(ctx, sub) {
      const id = ctx.oidc.client?.clientId;
      const account = await nativeAccount(sub, id);
      if (!account) return;
      return {
        accountId: sub,
        claims: async () => {
          if (!id) throw new Error("Missing client");
          const current = await nativeAccount(sub, id);
          if (!current || current.revision !== account.revision) throw new Error("Access changed");
          await watchAccess(ctx.oidc.provider, id, sub, current.revision);
          const scopes = (await registration(id))?.scopes;
          if (!scopes) throw new Error("Client disabled");
          return {
            sub,
            ...(scopes.includes("email") && current.email ? { email: current.email } : {}),
            ...(scopes.includes("profile") && current.name ? { name: current.name } : {}),
            ...(scopes.includes("groups")
              ? { groups: current.groups, mg_rev: current.revision, mg_protected: current.protected }
              : {}),
          };
        },
      };
    },
  });
  provider.proxy = true;
  provider.on("server_error", () => logger.warn("Native authorization request failed"));
  provider.on("backchannel.error", (_ctx, _err, client, sub, sid) => {
    if (client.backchannelLogoutUri && sid)
      void retrySignOut(client.backchannelLogoutUri, { client: client.clientId, sub, sid }).catch(() =>
        logger.warn("Could not queue browser sign-out"),
      );
  });
  return provider;
}
