import { storedSecrets } from "../core/crypto";
import { describeRotation, rotateSecrets, type SecretColumn } from "../core/rotate-secrets";
import { getPool } from "../db/client";
import { operator, record } from "../engine/audit";
import { UsageError, type Io } from "./command";

/** Every column with values of `encrypt`. */
const SECRETS: SecretColumn[] = [
  { table: "iam_connection", column: "secret_data" },
  { table: "native_client", column: "secret" },
  // ID tokens for sign-out at the provider. Without one, a session signs out of this app only.
  { table: "iam_session", column: "id_token", expires: true },
  // Among the login's own artifacts, which NATIVE_SECRET encrypts.
  { table: "native_artifact", column: "payload", expires: true },
];

/** `cli rotate-secrets`: encrypts stored secrets again with the first key in ENCRYPTION_KEY. */
export async function runRotateSecrets(args: string[], io: Io): Promise<number> {
  if (args.length > 0) throw new UsageError("rotate-secrets takes no arguments.");
  const actor = operator("cli rotate-secrets");
  // Before the first change: a run that stops halfway has changed secrets too.
  await record("connection.secrets_rotation_started", "Started to encrypt stored secrets again", { actor });
  const rotation = await rotateSecrets(getPool(), SECRETS, storedSecrets).catch(async (error: unknown) => {
    const summary = "Stopped with an error; some secrets may be encrypted again";
    // The error that stopped the run counts, also when the database is gone.
    await record("connection.secrets_rotation_incomplete", summary, { actor }).catch(() => undefined);
    throw error;
  });
  const { lines, done } = describeRotation(rotation);
  await record(
    done ? "connection.secrets_rotated" : "connection.secrets_rotation_incomplete",
    done ? lines[0]! : lines.join(" "),
    { actor },
  );
  (done ? io.out : io.err)(`${lines.join("\n")}\n`);
  return done ? 0 : 1;
}
