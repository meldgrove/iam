import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { overrideConfigForTests, resetConfigForTests } from "../config";
import { decrypt, encrypt, generateKey } from "../core/crypto";
import { getPool } from "../db/client";
import { auditEvents, nativeArtifacts, nativeClients, sessions } from "../db/schema";
import { q } from "../db/tx";
import { encryptSecrets } from "../engine/connections";
import { makeConnection, makeUser, useEngineFixtures } from "../test/fixtures";
import { runRotateSecrets } from "./rotate-secrets";

const [OLD, NEW] = [generateKey(), generateKey()];
const soon = () => new Date(Date.now() + 60_000);

/** Every value of `encrypt`, found by looking at every column of the database. */
async function sealedValues() {
  const { rows: columns } = await getPool().query<{ table: string; column: string }>(
    `SELECT table_name AS "table", column_name AS "column" FROM information_schema.columns
     WHERE table_schema = 'public' AND data_type IN ('text', 'jsonb', 'character varying')`,
  );
  const found: string[] = [];
  for (const { table, column } of columns) {
    const { rows } = await getPool().query<{ value: string }>(
      `SELECT "${column}"::text AS value FROM "${table}" WHERE "${column}"::text ~ '(gAAAA|v2:)'`,
    );
    found.push(...rows.map(({ value }) => value));
  }
  return found.toSorted();
}

/** One value in every column that can hold one. */
async function seed() {
  const user = await makeUser("viewer");
  await makeConnection({ secretData: encryptSecrets({ token: "connection" }) });
  await q()
    .insert(nativeClients)
    .values({ id: "app", secret: encrypt("client"), registration: {} as never });
  await q()
    .insert(sessions)
    .values({ id: "session", userId: user.id, expiresAt: soon(), idToken: encrypt("id token") });
  await q()
    .insert(nativeArtifacts)
    .values([
      { model: "BundledLogout", id: "1", payload: encrypt("hint"), expiresAt: soon() },
      { model: "Session", id: "2", payload: "c2VhbGVkIHdpdGggTkFUSVZFX1NFQ1JFVA", expiresAt: soon() },
    ]);
}

async function rotate() {
  let output = "";
  const write = (text: string) => void (output += text);
  const code = await runRotateSecrets([], { readStdin: async () => "", out: write, err: write });
  return { code, output };
}

describe("cli rotate-secrets", () => {
  useEngineFixtures();
  beforeEach(() => overrideConfigForTests({ encryptionKeys: [OLD] }));
  afterEach(resetConfigForTests);

  it("moves every stored secret to the first key, so the old one can go", async () => {
    await seed();
    const plain = (await sealedValues()).map(decrypt).toSorted();
    expect(plain).toHaveLength(4);
    overrideConfigForTests({ encryptionKeys: [NEW, OLD] });
    expect(await rotate()).toMatchObject({ code: 0, output: expect.stringContaining("Encrypted again: 4.") });
    expect(await rotate()).toMatchObject({ code: 0, output: expect.stringContaining("Encrypted again: 0.") });
    overrideConfigForTests({ encryptionKeys: [NEW] });
    expect((await sealedValues()).map(decrypt).toSorted()).toEqual(plain);
    const events = await q()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "connection.secrets_rotated"));
    expect(events.map(({ summary }) => summary)).toContain("Encrypted again: 4. Already current: 0.");
  });

  it("reports secrets no key opens and leaves them, but not sign-out hints of old sessions", async () => {
    await seed();
    const before = await sealedValues();
    overrideConfigForTests({ encryptionKeys: [NEW] });
    const { code, output } = await rotate();
    expect(code).toBe(1);
    expect(output).toContain("Cannot be read: 1 in iam_connection.secret_data.");
    expect(output).toContain("Cannot be read: 1 in native_client.secret.");
    expect(output).not.toContain("iam_session");
    const events = await q().select().from(auditEvents);
    const actions = events.map(({ action }) => action).filter((action) => action.includes("secrets_"));
    expect(actions.toSorted()).toEqual([
      "connection.secrets_rotation_incomplete",
      "connection.secrets_rotation_started",
    ]);
    expect(await sealedValues()).toEqual(before);
  });

  it("records a run that an error stops", async () => {
    await seed();
    overrideConfigForTests({ encryptionKeys: [NEW, OLD] });
    await getPool().query("ALTER TABLE native_client RENAME TO native_client_gone");
    try {
      await expect(rotate()).rejects.toThrow("native_client");
    } finally {
      await getPool().query("ALTER TABLE native_client_gone RENAME TO native_client");
    }
    const events = await q()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "connection.secrets_rotation_incomplete"));
    expect(events).toHaveLength(1);
  });

  it("reports a damaged secret", async () => {
    await seed();
    await getPool().query("UPDATE iam_connection SET secret_data = substr(secret_data, 2)");
    expect(await rotate()).toMatchObject({
      code: 1,
      output: expect.stringContaining("Cannot be read: 1 in iam_connection.secret_data."),
    });
  });
});
