import { storedSecrets } from "../core/crypto";
import { describeRotation, rotateSecrets, type SecretColumn } from "../core/rotate-secrets";
import { getPool } from "../db/client";
import { operator, record } from "../engine/audit";
import { UsageError, type Io } from "./command";

/** Every column with values of `encrypt`. */
const SECRETS: SecretColumn[] = [
  { table: "iam_connection", column: "secret_data" },
  { table: "native_client", column: "secret" },
];
/** ID tokens for sign-out at the provider. They end with their session. */
const SIGN_OUT: SecretColumn[] = [
  { table: "iam_session", column: "id_token" },
  { table: "native_artifact", column: "payload" },
];

/** `cli rotate-secrets`: encrypts stored secrets again with the first key in ENCRYPTION_KEY. */
export async function runRotateSecrets(args: string[], io: Io): Promise<number> {
  if (args.length > 0) throw new UsageError("rotate-secrets takes no arguments.");
  const secrets = await rotateSecrets(getPool(), SECRETS, storedSecrets);
  const signOut = await rotateSecrets(getPool(), SIGN_OUT, storedSecrets);
  const { lines, done } = describeRotation({
    renewed: secrets.renewed + signOut.renewed,
    current: secrets.current + signOut.current,
    busy: secrets.busy + signOut.busy,
    // A session whose key is gone signs out of this app only, and expires. Nobody can repair it.
    unreadable: secrets.unreadable,
  });
  await record("connection.secrets_rotated", lines[0]!, { actor: operator("cli rotate-secrets") });
  (done ? io.out : io.err)(`${lines.join("\n")}\n`);
  return done ? 0 : 1;
}
