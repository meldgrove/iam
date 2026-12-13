import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { config } from "../config";

export function signingKeys() {
  // Parsing errors must never include a fragment of a private signing key.
  try {
    return parseKeys();
  } catch {
    throw new Error("NATIVE_SIGNING_KEYS must contain a private RS256 signing key and distinct key IDs");
  }
}
function parseKeys() {
  const keys = z
    .array(
      z.object({
        alg: z.literal("RS256"),
        use: z.literal("sig"),
        kid: z.string().min(1),
        kty: z.literal("RSA"),
        n: z.string().min(342),
        e: z.string(),
        d: z.string().optional(),
        p: z.string().optional(),
        q: z.string().optional(),
        dp: z.string().optional(),
        dq: z.string().optional(),
        qi: z.string().optional(),
      }),
    )
    .nonempty()
    .parse(JSON.parse(Buffer.from(config().NATIVE_SIGNING_KEYS!, "base64url").toString()));
  if (!keys[0]?.d || new Set(keys.map((k) => k.kid)).size !== keys.length)
    throw new Error("Set a private signing key first and use distinct key IDs");
  return keys;
}
export function derive(purpose: string) {
  return createHmac("sha256", config().NATIVE_SECRET!).update(purpose).digest();
}

// Bind opaque authorization artifacts to their type and lookup key.
export function seal(context: string, value: unknown) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", derive("artifacts"), nonce);
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url");
}

export function open<T>(context: string, envelope: string): T {
  const data = Buffer.from(envelope, "base64url");
  const cipher = createDecipheriv("aes-256-gcm", derive("artifacts"), data.subarray(0, 12));
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString()) as T;
}
