import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { loopbackHost, type ClientInput } from "@iam/shared/api/native";
import { config } from "../config";
import { encrypt } from "../core/crypto";
import { accessProfiles, nativeClients, teams, type User } from "../db/schema";
import { atomic, q } from "../db/tx";
import { record } from "../engine/audit";
import { conflict, notFound, validationError } from "../http/errors";

async function checkRegistration(input: ClientInput) {
  for (const key of ["redirectUri", "logoutUri", "backchannelUri"] as const) {
    const value = input[key];
    if (!value) continue;
    const url = new URL(value);
    if ((url.protocol !== "https:" || loopbackHost(url.hostname)) && !config().isDevelopment)
      throw validationError({ [key]: "Use HTTPS and a non-loopback address in production." });
    if (key === "backchannelUri" && url.origin !== new URL(input.redirectUri).origin)
      throw validationError({ [key]: "Use the same origin as the sign-in callback." });
  }
  for (const source of ["team", "profile"] as const) {
    const ids = input.rules.filter((item) => item.source === source).map((item) => item.id);
    if (!ids.length) continue;
    const table = source === "team" ? teams : accessProfiles;
    const existing = await q()
      .select({ id: table.id })
      .from(table)
      .where(inArray(table.id, ids))
      .for("key share");
    if (existing.length !== ids.length)
      throw validationError({ rules: "Choose existing teams and profiles." });
  }
}

/** Changing a callback would send credentials to a new recipient. Require
 * a separate registration with a new secret for a different endpoint. */
export function saveClient(actor: User, input: ClientInput, id?: string) {
  return atomic(async () => {
    await checkRegistration(input);
    let issued: { id: string; secret?: string };
    if (id) {
      const [old] = await q()
        .select()
        .from(nativeClients)
        .where(and(eq(nativeClients.id, id), eq(nativeClients.enabled, true)))
        .for("update");
      if (!old) throw notFound();
      if (
        (["redirectUri", "logoutUri", "backchannelUri"] as const).some(
          (key) => input[key] !== old.registration[key],
        )
      )
        throw conflict("Register a new client to change callback addresses.");
      await q()
        .update(nativeClients)
        .set({ registration: input, revision: randomUUID() })
        .where(eq(nativeClients.id, id));
      issued = { id };
    } else {
      const clientId = randomUUID();
      const secret = randomBytes(32).toString("base64url");
      await q()
        .insert(nativeClients)
        .values({ id: clientId, secret: encrypt(secret), registration: input });
      issued = { id: clientId, secret };
    }
    await record(
      id ? "native.client.changed" : "native.client.created",
      id ? "Changed sign-in permissions" : "Registered a sign-in client",
      {
        actor,
        target: { type: "native_client", id: issued.id },
        details: { scopes: input.scopes, rules: input.rules },
      },
    );
    return issued;
  });
}

export function disableClient(actor: User, id: string) {
  return atomic(async () => {
    const [row] = await q()
      .update(nativeClients)
      .set({ enabled: false, revision: randomUUID() })
      .where(and(eq(nativeClients.id, id), eq(nativeClients.enabled, true)))
      .returning({ id: nativeClients.id });
    if (!row) throw notFound();
    await record("native.client.disabled", "Disabled a sign-in client", {
      actor,
      target: { type: "native_client", id },
    });
    return { id };
  });
}
