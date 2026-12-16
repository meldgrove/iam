import { request } from "node:http";
import { json } from "node:stream/consumers";
import { decodeJwt } from "jose";
import { z } from "zod";
import { config } from "../config";

export const identifier = z.string().regex(/^\d{1,32}$/);

// Only the two private sockets are mounted in web. Neither service accepts a
// provider hostname, arbitrary method or path from a request.
export function identityService(
  socket: "/reader/check" | "/control/actions",
  body: unknown,
): Promise<unknown> {
  const bytes = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: socket,
        method: "POST",
        path: "/",
        headers: { "content-length": bytes.length },
        signal: AbortSignal.timeout(socket === "/reader/check" ? 4000 : 45000),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          if (res.statusCode === 409 && socket === "/control/actions") resolve({ denied: "service" });
          else reject(new Error("Identity service refused request"));
          return;
        }
        json(res).then(resolve, reject);
      },
    );
    req.on("error", reject);
    req.end(bytes);
  });
}
export async function passkey(sub: string, sid: string, fresh = false) {
  const result = await identityService("/reader/check", { sub, sid, fresh });
  return z.object({ active: z.boolean() }).parse(result).active;
}

// Only for a token whose signature and audience IAM verified at sign-in.
export function bundledClaims(token: string) {
  try {
    const { oidcIssuer, OIDC_CLIENT_ID } = config();
    const c = z
      .object({
        sid: identifier,
        sub: identifier,
        iss: z.literal(oidcIssuer),
        aud: z.union([z.string(), z.array(z.string())]),
        auth_time: z.int(),
      })
      .parse(decodeJwt(token));
    if ([c.aud].flat().includes(OIDC_CLIENT_ID)) return c;
  } catch {
    /* Different authority or a corrupt session. */
  }
  return null;
}
export async function bundledSession(token: string, subject: string | null, fresh = false) {
  const data = bundledClaims(token);
  if (
    !data ||
    data.sub !== subject ||
    data.auth_time * 1000 > Date.now() + 30000 ||
    (data.auth_time + (fresh ? 300 : 43200)) * 1000 <= Date.now()
  )
    return false;
  return passkey(data.sub, data.sid, fresh).catch(() => false);
}
