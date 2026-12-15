import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";

export const digest = (data) => createHash("sha256").update(data).digest("hex");

export function create(path, bytes) {
  writeFileSync(path, bytes, { mode: 0o600, flag: "wx", flush: true });
}

export function syncDirectory(path) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Every seal and claim runs in a fresh process. Only the candidate's actual
// digests cross into the verifier. It gets no prior in-memory approval.
export function ledger(vault, action, name, proof, state) {
  const result = spawnSync(process.execPath, [import.meta.filename], {
    env: {},
    encoding: "utf8",
    input: JSON.stringify({ vault, action, name, proof, state }),
  });
  if (result.status === 2) throw new Error("No current approval");
  if (result.status !== 0) throw new Error("Ledger process failed");
  return result.stdout;
}

function update({ vault, action, name, proof, state }) {
  const trust = vault + "/trust";
  const current = trust + "/current";
  if (name !== "earlier" && name !== "latest") throw new Error();
  const entry = trust + "/" + name;
  if (
    name === "latest" &&
    readFileSync(trust + "/earlier.spent", "utf8") !== digest(readFileSync(trust + "/earlier"))
  )
    throw new Error();

  // Only fresh stack provisioning creates the trust directory.
  if (action === "seal") {
    const record = JSON.stringify({ name, proof, state });
    create(entry, record);
    syncDirectory(trust);
    create(current, digest(record));
    syncDirectory(trust);
    return;
  }

  const record = readFileSync(entry);
  const seal = digest(record);
  const saved = JSON.parse(record);
  if (
    action !== "claim" ||
    readFileSync(current, "utf8") !== seal ||
    saved.name !== name ||
    saved.proof !== proof
  )
    throw new Error();

  // An exclusive, permanent receipt also blocks replay of a copied approval.
  // Never grant permission to write until both changes are durable.
  create(entry + ".spent", seal);
  syncDirectory(trust);
  unlinkSync(current);
  syncDirectory(trust);
  process.stdout.write(saved.state);
}

if (import.meta.main) {
  try {
    update(JSON.parse(readFileSync(0, "utf8")));
  } catch {
    // Missing, malformed, spent or unavailable trust state always fails closed.
    process.exitCode = 2;
  }
}
