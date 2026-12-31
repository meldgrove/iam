import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Format } from "./envelope";

/**
 * Fernet (AES-128-CBC with HMAC-SHA256): the format of the Django version, so
 * secrets it stored stay readable. A token is the version, the time, the IV,
 * the text and the HMAC, in url-safe base64. It always starts with `gAAAA`,
 * the version and the first bytes of the time.
 */
const VERSION = 0x80;

const parts = (key: Buffer) => ({ signing: key.subarray(0, 16), encryption: key.subarray(16) });

export const fernet: Format = {
  // Python also reads one that is wrapped into lines, and so does Buffer.
  matches: (stored) => /^\s*gAAAA[\w\s-]+(?:=\s*){0,2}$/.test(stored),
  seal(key, plain) {
    const { signing, encryption } = parts(key);
    const header = Buffer.alloc(9);
    header[0] = VERSION;
    header.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)), 1);
    const iv = randomBytes(16);
    const cipher = createCipheriv("aes-128-cbc", encryption, iv);
    const body = Buffer.concat([header, iv, cipher.update(plain, "utf8"), cipher.final()]);
    const mac = createHmac("sha256", signing).update(body).digest();
    // With padding, as Python writes it.
    return Buffer.concat([body, mac]).toString("base64").replaceAll("+", "-").replaceAll("/", "_");
  },
  open(key, stored) {
    const { signing, encryption } = parts(key);
    const data = Buffer.from(stored, "base64url");
    // Version, time, IV, at least one block, HMAC.
    if (data.length < 1 + 8 + 16 + 16 + 32 || data[0] !== VERSION) return null;
    const body = data.subarray(0, -32);
    if (!timingSafeEqual(data.subarray(-32), createHmac("sha256", signing).update(body).digest()))
      return null;
    try {
      const decipher = createDecipheriv("aes-128-cbc", encryption, body.subarray(9, 25));
      return Buffer.concat([decipher.update(body.subarray(25)), decipher.final()]).toString("utf8");
    } catch {
      return null;
    }
  },
};
