import { createHash, randomBytes } from "node:crypto";
import { config } from "../config";
import { envelope, FORMATS } from "./envelope";
import { fernet } from "./fernet";

/**
 * Encryption of connection secrets at rest. ENCRYPTION_KEY holds one or more
 * keys, separated by commas: the first one encrypts, every key decrypts. How
 * to change a key: docs/configuration.md.
 *
 * Also reads Fernet, the format of the Django version. A new format is read by
 * one release before a later one writes it, so a rollback can read everything.
 */
const secrets = envelope({ ...FORMATS, fernet }, "v2");

/** A stored secret was encrypted with a key that is no longer configured. */
export class SecretUnreadable extends Error {
  constructor() {
    super("A stored secret cannot be decrypted with the configured ENCRYPTION_KEY.");
    this.name = "SecretUnreadable";
  }
}

function parseKey(value: string): Buffer {
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length !== 32)
    throw new Error("ENCRYPTION_KEY must be Fernet keys: 32 url-safe base64-encoded bytes each.");
  return bytes;
}

function keys(): Buffer[] {
  const settings = config();
  if (settings.encryptionKeys.length > 0) return settings.encryptionKeys.map(parseKey);
  if (!settings.isDevelopment) throw new Error("Set ENCRYPTION_KEY to encrypt connection secrets.");
  // Development and tests only: derived from the development secret.
  return [createHash("sha256").update(`iam-dev:${settings.AUTH_SECRET}`).digest()];
}

/** For errors that callers show: a key that is missing, not a key that is malformed. */
function reading<T>(read: (all: Buffer[]) => T): T {
  const all = keys();
  try {
    return read(all);
  } catch {
    throw new SecretUnreadable();
  }
}

export const encrypt = (value: string) => secrets.encrypt(keys(), value);

export const decrypt = (stored: string) => reading((all) => secrets.decrypt(all, stored));

/** What `rotate-secrets` needs: a value of the first key and the current format stays as it is. */
export const storedSecrets = {
  isSealed: secrets.isSealed,
  renew: (stored: string) => reading((all) => secrets.renew(all, stored)),
};

/** A new ENCRYPTION_KEY value: url-safe base64 with padding, as Python's Fernet writes it. */
export function generateKey(): string {
  return randomBytes(32).toString("base64").replaceAll("+", "-").replaceAll("/", "_");
}
