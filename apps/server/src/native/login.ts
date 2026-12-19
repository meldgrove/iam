import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { z } from "zod";
import { config } from "../config";
import { getPool } from "../db/client";
import { logger } from "../logger";
import { accountSettings, beginChange, finishChange } from "./account";
import { accountPage } from "./account-page";
import { digest, nativeAccount } from "./directory";
import { startNotifications } from "./notifications";
import { notice, passkeyPage } from "./page";
import { authenticate, beginAuthentication, beginEnrollment, creationOptions, register } from "./passkeys";
import { createProvider, flowCookie } from "./provider";
import { browserActive, registration, revisions } from "./store";

class InvalidClient extends Error {}

const statusInput = z.strictObject({
  client_id: z.string().min(1).max(128),
  client_secret: z.string().min(1).max(512),
  sub: z.string().min(1).max(200),
  sid: z.string().min(1).max(256).optional(),
});
export async function status(input: unknown) {
  const { client_id, client_secret, sub, sid } = statusInput.parse(input);
  const client = await registration(client_id);
  if (!client || !timingSafeEqual(Buffer.from(digest(client_secret)), Buffer.from(digest(client.secret))))
    throw new InvalidClient("Client authentication failed");
  const account = await nativeAccount(sub, client_id);
  if (!account || (sid && !(await browserActive(sub, client_id, sid)))) return { active: false };
  return {
    active: true,
    sub,
    protected: client.scopes.includes("groups") && account.protected,
    groups: account.groups,
    revision: account.revision,
  };
}

async function body(req: IncomingMessage): Promise<unknown> {
  if (req.method !== "POST" || req.headers["content-type"]?.split(";")[0] !== "application/json")
    throw new Error("Expected JSON");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > 65536) throw new Error("Too large");
    chunks.push(part);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

function json(res: ServerResponse, data: unknown) {
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(data));
}

const cookie = () => (config().oidcIssuer.startsWith("https:") ? "__Host-mg_proof" : "mg_proof");
function cookieValue(req: IncomingMessage, name: string) {
  return req.headers.cookie
    ?.split(/;\s*/)
    .find((x) => x.startsWith(name + "="))
    ?.slice(name.length + 1);
}
function challenge(res: ServerResponse, proof: { options: unknown; token: string }) {
  const secure = config().oidcIssuer.startsWith("https:") ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    cookie() + "=" + proof.token + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=120" + secure,
  );
  json(res, proof.options);
}

const attempts = new Map<string, number>();
function withinLimit(req: IncomingMessage) {
  const key =
    (req.headers["x-forwarded-for"]?.toString().split(",").at(-1)?.trim() || req.socket.remoteAddress || "") +
    ":" +
    Math.floor(Date.now() / 60000);
  if (attempts.size > 10000) attempts.clear();
  const count = (attempts.get(key) ?? 0) + 1;
  attempts.set(key, count);
  return count <= 90;
}

export function loginServer(provider = createProvider()) {
  const oidc = provider.callback();
  const origin = new URL(config().oidcIssuer);
  async function route(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cache-Control", "no-store");
    if (req.url === "/-/healthz" || req.url === "/-/readyz") {
      if (req.url === "/-/readyz") await getPool().query("SELECT 1 FROM native_identity LIMIT 1");
      return json(res, { ok: true });
    }
    if (req.headers.host !== origin.host || !req.url?.startsWith("/") || req.url.startsWith("//")) {
      res.writeHead(400).end();
      return;
    }
    req.headers["x-forwarded-host"] = origin.host;
    req.headers["x-forwarded-proto"] = origin.protocol.slice(0, -1);
    const { pathname: path, searchParams } = new URL(req.url, origin);
    if (path === "/native/status") {
      const input = await body(req);
      try {
        return json(res, await status(input));
      } catch (error) {
        if (error instanceof InvalidClient || error instanceof z.ZodError) throw error;
        // A temporary failure is not a decision to revoke the last known grant.
        logger.warn("Native access check unavailable");
        res.statusCode = 503;
        return json(res, { error: "unavailable" });
      }
    }
    if (path === "/") {
      res.writeHead(302, { location: "/enroll" }).end();
      return;
    }
    const match = /^\/(account|enroll|add|interaction\/([A-Za-z0-9_-]+))(?:\/(options|verify))?$/.exec(path);
    // Security: a sign-in in progress is shown, used and finished (/auth/<uid>) only in
    // the browser that started it. The provider's own cookies do not prove that (flowCookie).
    const started = match?.[2] ?? /^\/auth\/([A-Za-z0-9_-]+)$/.exec(path)?.[1];
    if (started && cookieValue(req, flowCookie(started)) !== "1") throw new Error("Foreign sign-in");
    if (!match) return oidc(req, res);
    const [, base, uid, action] = match;
    const de = /^de\b/i.test(req.headers["accept-language"] ?? "");
    const interaction = uid ? await provider.interactionDetails(req, res) : undefined;
    if (uid && interaction?.uid !== uid) throw new Error("Unexpected interaction");
    const clientId = interaction?.params.client_id;
    const client = typeof clientId === "string" ? await registration(clientId) : null;
    if (uid && !client) throw new Error("Client unavailable");
    if (interaction && interaction.prompt.name !== "login") {
      const { prompt, grantId, session } = interaction;
      const sub = session?.accountId;
      if (
        req.method !== "GET" ||
        action ||
        !client ||
        prompt.name !== "consent" ||
        !sub ||
        !(await nativeAccount(sub, client.id))
      )
        throw new Error("Access denied");
      const grant = grantId
        ? await provider.Grant.find(grantId)
        : new provider.Grant({ clientId: client.id, accountId: sub });
      if (!grant || grant.accountId !== sub || grant.clientId !== client.id) throw new Error("Invalid grant");
      const scopes = z.array(z.string()).parse(prompt.details.missingOIDCScope ?? []);
      if (!scopes.every((scope) => client.scopes.includes(scope))) throw new Error("Scope unavailable");
      if (scopes.length) grant.addOIDCScope(scopes.join(" "));
      return provider.interactionFinished(
        req,
        res,
        { consent: { grantId: await grant.save() } },
        { mergeWithLastSubmission: true },
      );
    }
    if (!action && req.method === "GET") {
      if (base === "account" || base === "add") {
        const session = await provider.Session.get(provider.createContext(req, res));
        // Older IAM settings linked straight to /add. Other apps share /account.
        const fromIam =
          !!session.authorizations?.[config().OIDC_CLIENT_ID]?.sid &&
          (base === "add" || searchParams.get("from") === "iam");
        res.end(
          base === "account"
            ? accountPage(res, await accountSettings(session), de, fromIam)
            : passkeyPage(res, "add", de, "", fromIam),
        );
        return;
      }
      res.end(passkeyPage(res, uid ? "login" : "enroll", de, client?.name));
      return;
    }
    if (!withinLimit(req)) {
      res.writeHead(429).end();
      return;
    }
    if (req.headers.origin !== origin.origin || !action) throw new Error("Wrong origin");
    const input = await body(req);
    const settings =
      base === "account"
        ? await accountSettings(await provider.Session.get(provider.createContext(req, res)))
        : null;
    if (base === "account" && !settings) throw new Error("Sign in first");
    if (action === "options") {
      if (settings) return challenge(res, await beginChange(settings, input));
      const options =
        base === "enroll"
          ? await beginEnrollment(z.object({ code: z.string().min(1).max(128) }).parse(input).code)
          : await beginAuthentication("/" + base);
      return challenge(res, options);
    }
    const token = cookieValue(req, cookie());
    if (!token) throw new Error("Missing ceremony");
    if (settings) {
      const registration = await finishChange(settings, token, input);
      if (registration) return challenge(res, registration);
      return json(res, { ok: true });
    }
    if (base === "enroll") {
      await register(token, input as RegistrationResponseJSON);
      return json(res, { ok: true });
    }
    const credential = input as AuthenticationResponseJSON;
    const account = await authenticate("/" + base, token, credential);
    if (base === "add") return challenge(res, await creationOptions(account, credential.id));
    if (!client || !(await nativeAccount(account.sub, client.id))) throw new Error("Access denied");
    const url = await provider.interactionResult(
      req,
      res,
      { login: { accountId: account.sub, ts: Math.floor(Date.now() / 1000), amr: ["passkey"] } },
      { mergeWithLastSubmission: false },
    );
    json(res, { url });
  }
  return createServer({ requestTimeout: 15000, headersTimeout: 12000 }, (req, res) => {
    void revisions
      .run(new Map(), () => route(req, res))
      .catch((error: unknown) => {
        if (res.headersSent) {
          res.end();
          return;
        }
        logger.warn({ type: error instanceof Error ? error.name : "unknown" }, "Login request refused");
        res.statusCode = req.url?.startsWith("/-/") ? 503 : 403;
        if (req.method === "GET")
          res.end(
            notice(res, "Access unavailable", "Return to the app to try again, or contact an administrator."),
          );
        else json(res, { error: "denied" });
      });
  });
}

export function startLogin() {
  const provider = createProvider();
  const server = loginServer(provider);
  server.listen(config().PORT, config().HOST, () =>
    logger.info({ port: config().PORT }, "Login service listening"),
  );
  const stop = startNotifications(provider);
  return async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stop();
  };
}
