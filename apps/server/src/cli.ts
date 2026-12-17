import type { ReadStream } from "node:tty";
import { eq, ne } from "drizzle-orm";
import { closeDb } from "./db/client";
import { runMigrations } from "./db/migrate";
import { runNative } from "./cli/native";
import { connections, nativeClients } from "./db/schema";
import { atomic, q } from "./db/tx";
import { generateKey, rotate } from "./core/crypto";
import { runStaff } from "./cli/staff";
import { operator, record } from "./engine/audit";
import { seedDemo } from "./engine/demo";
import { config } from "./config";
import { adapterNames, runSettings, SETTING_NAMES } from "./cli/settings";
import { runTokens, TOKEN_KINDS } from "./cli/tokens";
import { runPeople } from "./cli/people";
import { runGroups, runProfiles, runTeams } from "./cli/policy";
import { UsageError, type Io } from "./cli/command";

/**
 * Commands for operators (docs/deployment.md); `cli help` lists them. In
 * the image: `docker compose run --rm -T migrate cli <command>`, or `cli …`
 * in a running container (the image has it on its PATH).
 */

const HELP = `Meldgrove IAM operator commands. On a server: docker compose run --rm -T migrate cli <command>

  settings list [--json]                     every setting: name, set or not, hints (never a secret)
  settings show <name> [--id <id>]           what the admin page shows, as JSON
  settings show connections --adapter <slug> the fields of an adapter
  settings apply <name> [--id <id>]          save the JSON body on stdin, as the admin page does;
                                             connections without --id: add one, print its ID
  settings remove connections --id <id>      delete a connection
  settings test connections --id <id>        the test button
  settings import-groups connections --id <id>
                                             the Import groups button
  settings sync connections --id <id>        Compare accounts now (Import people now for an HR system)
  groups list [--json]                       the groups teams and profiles can grant, with their IDs
  teams list [--json]                        the teams: ID, name, members, groups
  teams show --id <id>                       a team's edit form, as JSON: the body for apply
  teams apply [--id <id>]                    save a team from the JSON body on stdin; without --id: add one
  teams remove --id <id>                     delete a team
  teams take-members                         put people in the teams made from groups their account is in now (adds only)
  profiles list|show|apply|remove            the same for access profiles
  people list [--json]                       everyone not archived: ID, name, email, type, status, team, profile
  people show --id <id>                      a person's edit form, as JSON: the body for apply
  people apply [--id <id>]                   save a person from the JSON body on stdin; without --id: add one
  people start <kind> --id <id>              start onboarding, access_update or offboarding
                                             people commands print personal data: run them with
                                             docker compose exec -T web cli …: Docker logs what "run" prints
  tokens create api-key --name <name>        a new API key for another app, alone on stdout; run it with
                                             docker compose exec -T web cli …: Docker logs what "run" prints
  tokens list [--json]                       the API keys (never a key)
  tokens revoke <id>                         revoke an API key
  native bootstrap                           first superadmin (JSON email on stdin), prints enrollment code
  native plan                                preview transfer of one independent local superadmin
  native apply --review HASH                 switch that user to IAM-only passkeys, print enrollment code
  native rollback --revision UUID            restore the prior external sign-in with its settings
  native recover --id <userId>               verify a privileged app user, replace access with a code
  staff status                               show app user IDs and link state
  staff plan                                 review provider and user mappings on stdin
  staff apply --review HASH                  apply the same reviewed mapping
  staff rollback --revision UUID             restore the previous provider mapping
  generate-key                               print a new ENCRYPTION_KEY value
  rotate-secrets                             re-encrypt connection secrets with the first ENCRYPTION_KEY
  migrate                                    apply database migrations
  seed-demo [--admin-email <address>]        demo data (development only)
  help                                       this list

Settings: ${SETTING_NAMES.join(", ")}. Token kinds: ${TOKEN_KINDS.join(", ")}.
${adapterNames()}
Secrets go only on stdin, never as arguments. Exit codes: 0 done, 1 refused, 2 wrong command.
Docs: docs/deployment.md, "Settings from the command line".
`;

/** The longest body on stdin. */
const MAX_STDIN_BYTES = 1024 * 1024;

const tooLong = () => new UsageError("The body on stdin is longer than 1 MB.");

/**
 * A body pasted into a terminal (Coolify's): read in raw mode, so the terminal shows
 * nothing and does not cut a line at its 4 KiB limit. Ctrl-D ends the body; Ctrl-C
 * stops the command. The rest of a body over the limit is read and dropped, still in
 * raw mode, until Ctrl-D. Node restores the terminal's mode when the process exits.
 */
function readPasted(): Promise<Buffer> {
  const stdin = process.stdin as ReadStream;
  stdin.setRawMode(true);
  process.stderr.write("Paste the JSON body (it is not shown), then press Ctrl-D.\n");
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (error?: Error) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      if (error) reject(error);
      else resolve(Buffer.concat(chunks));
    };
    const onData = (chunk: Buffer) => {
      const end = chunk.indexOf(0x04);
      const cancel = chunk.indexOf(0x03);
      if (cancel !== -1 && (end === -1 || cancel < end)) {
        finish();
        process.exit(130);
      }
      const part = end === -1 ? chunk : chunk.subarray(0, end);
      size += part.length;
      if (size > MAX_STDIN_BYTES) chunks.length = 0;
      else chunks.push(part);
      if (end !== -1) finish(size > MAX_STDIN_BYTES ? tooLong() : undefined);
    };
    stdin.on("data", onData);
    stdin.resume();
  });
}

async function readPiped(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_STDIN_BYTES) throw tooLong();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const processIo: Io = {
  // A body pasted in a terminal is not shown; a heredoc would put it into the shell's history.
  readStdin: async () => (process.stdin.isTTY ? await readPasted() : await readPiped()).toString("utf8"),
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

async function rotateSecrets() {
  let count = 0;
  let clients = 0;
  await atomic(async () => {
    const rows = await q().select().from(connections).where(ne(connections.secretData, "")).for("update");
    for (const connection of rows) {
      await q()
        .update(connections)
        .set({ secretData: rotate(connection.secretData) })
        .where(eq(connections.id, connection.id));
      count += 1;
    }
    const registrations = await q().select().from(nativeClients).for("update");
    for (const client of registrations) {
      await q()
        .update(nativeClients)
        .set({ secret: rotate(client.secret) })
        .where(eq(nativeClients.id, client.id));
      clients++;
    }
    await record(
      "connection.secrets_rotated",
      `Re-encrypted the secrets of ${count} connection(s) and ${clients} native client(s)`,
      { actor: operator("cli rotate-secrets") },
    );
  });
  if (clients) process.stdout.write(`Re-encrypted ${clients} native client secret(s).\n`);
  process.stdout.write(`Re-encrypted the secrets of ${count} connection(s).\n`);
}

async function main(args: string[]) {
  const [command, ...rest] = args;
  switch (command) {
    case "generate-key":
      process.stdout.write(`${generateKey()}\n`);
      return;
    case "native":
      process.exitCode = await runNative(rest, processIo);
      return;
    case "staff":
      process.exitCode = await runStaff(rest, processIo);
      return;
    case "rotate-secrets":
      return rotateSecrets();
    case "migrate":
      return runMigrations();
    case "seed-demo":
      if (!config().isDevelopment) throw new Error("seed-demo runs only with NODE_ENV=development.");
      await seedDemo(option(rest, "--admin-email") ?? "admin@example.invalid");
      process.stdout.write("Demo data ready.\n");
      return;
    case "settings":
      process.exitCode = await runSettings(rest, processIo);
      return;
    case "tokens":
      process.exitCode = await runTokens(rest, processIo);
      return;
    case "groups":
      process.exitCode = await runGroups(rest, processIo);
      return;
    case "teams":
      process.exitCode = await runTeams(rest, processIo);
      return;
    case "profiles":
      process.exitCode = await runProfiles(rest, processIo);
      return;
    case "people":
      process.exitCode = await runPeople(rest, processIo);
      return;
    case "help":
    case "--help":
      process.stdout.write(HELP);
      return;
    default:
      process.stderr.write(HELP);
      process.exitCode = 2;
  }
}

main(process.argv.slice(2))
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
