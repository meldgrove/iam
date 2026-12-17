import { request } from "node:http";
import { json } from "node:stream/consumers";

// Only the private Compose network and the operator's loopback port carry API traffic.
// Do not forward redirects, log bodies or put bearer tokens in command arguments.
export function provider(issuer, token, port) {
  return (method, path, body) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: port ? "127.0.0.1" : process.env.BUNDLED_PROVIDER || "provider.example.invalid",
          port: port || 8080,
          method,
          path,
          headers: {
            host: new URL(issuer).host,
            "x-forwarded-proto": "https",
            authorization: "Bearer " + token,
            "content-type": "application/json",
          },
          signal: AbortSignal.timeout(10_000),
        },
        (response) => {
          if (response.statusCode < 200 || response.statusCode >= 300) {
            response.resume();
            reject(
              Object.assign(new Error("Provider request failed"), {
                statusCode: response.statusCode,
                code: `ZITADEL ${method} HTTP ${response.statusCode}`,
              }),
            );
          } else if (response.statusCode === 204 || response.headers["content-length"] === "0") {
            response.resume();
            resolve();
          } else json(response).then(resolve, reject);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
}

// A subject or session ID comes from a database row or a stored token. Check
// it where the path is built, so no caller can reach another provider route.
export function providerId(value) {
  if (typeof value !== "string" || !/^\d{1,32}$/.test(value)) throw new Error("Invalid provider ID");
  return value;
}

export async function challenge(api, issuer, sub) {
  const path = "/v2/users/" + providerId(sub) + "/passkeys";
  const { passkeyId, publicKeyCredentialCreationOptions } = await api("POST", path, {
    domain: new URL(issuer).hostname,
  });
  return { passkeyId, path: path + "/" + passkeyId, options: publicKeyCredentialCreationOptions.publicKey };
}

// v4.22 lists only verified keys. Neither addition nor recovery should
// make a decision from a partial list.
export async function passkeyIds(api, subject) {
  const path = "/v2/users/" + providerId(subject) + "/passkeys/_search";
  const { result = [], details } = await api("POST", path, {});
  const ids = result.map(({ id }) => id);
  if (
    !ids.every((id) => typeof id === "string" && /^\d{1,32}$/.test(id)) ||
    ids.length !== Number(details.totalResult ?? 0) ||
    new Set(ids).size !== ids.length
  )
    throw new Error("Incomplete provider key list");
  return ids;
}

// A missing session is a definitive denial, even during an app's outage grace.
// Other provider errors propagate so that a caller cannot mistake them for approval.
export async function verifiedPasskey(api, sid, subject, lifetime, after) {
  const { session } = await api("GET", "/v2/sessions/" + providerId(sid)).catch((error) => {
    if (error.statusCode === 404) return {};
    throw error;
  });
  const assertion = session?.factors?.webAuthN;
  const verifiedAt = Date.parse(assertion?.verifiedAt);
  const now = Date.now();
  return (
    session?.id === sid &&
    session.factors?.user?.id === subject &&
    assertion?.userVerified === true &&
    Date.parse(session.expirationDate) > now &&
    verifiedAt <= now &&
    now - verifiedAt < lifetime &&
    (!after || verifiedAt > after.getTime())
  );
}

export async function drainSessions(api, subject) {
  // Drain a page per round, including incomplete logins. A lost response
  // is safe to retry because the next round starts with a fresh read.
  const result = await api("POST", "/v2/sessions/search", {
    queries: [{ userIdQuery: { id: providerId(subject) } }],
  });
  for (const session of result.sessions ?? []) {
    if (session.factors?.user?.id !== subject || !/^\d+$/.test(session.id)) return false;
    await api("DELETE", "/v2/sessions/" + session.id);
  }
  return !result.sessions?.length && Number(result.details.totalResult ?? 0) === 0;
}
