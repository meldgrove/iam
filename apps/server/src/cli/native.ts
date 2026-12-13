import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { configured } from "../auth/policy";
import { activate } from "../auth/staff";
import { config } from "../config";
import { nativeIdentities, staffRevisions, users, type StaffPolicy } from "../db/schema";
import { atomic, q } from "../db/tx";
import { operator, record } from "../engine/audit";
import { conflict } from "../http/errors";
import { approveIdentity, changeIdentity, isPrivileged } from "../native/enrollment";
import { nativeAccount } from "../native/directory";
import { json, readJsonBody, run, UsageError, type Io } from "./command";

async function bootstrap(email: string) {
  const settings = config();
  const policy: StaffPolicy = {
    issuer: settings.oidcIssuer,
    clientId: settings.OIDC_CLIENT_ID,
    native: true,
    mode: "local",
    maxAgeSeconds: 900,
    directory: null,
  };
  if (!configured(policy)) throw conflict("Check the native provider and client settings.");
  const actor = operator("cli native bootstrap");
  await q().execute(sql`select pg_advisory_xact_lock(hashtext('iam.staff'))`);
  await q().execute(sql`lock table iam_user, native_identity in exclusive mode`);
  if (
    (await q().select({ id: users.id }).from(users).limit(1)).length ||
    (await q().select({ id: staffRevisions.id }).from(staffRevisions).limit(1)).length ||
    (await q().select({ sub: nativeIdentities.sub }).from(nativeIdentities).limit(1)).length
  )
    throw conflict("Bootstrap requires an empty user and identity directory.");
  const [user] = await q().insert(users).values({ email, role: "superadmin" }).returning({ id: users.id });
  const userId = user!.id;
  const sub = randomUUID();
  const revision = await activate(policy, [{ userId, subject: sub, role: "superadmin" }]);
  await record("staff.bootstrap", "Created the first native superadmin", {
    actor,
    target: { type: "user", id: userId },
    details: { revision },
  });
  return { userId, ...(await approveIdentity({ bootstrapUserId: userId }, actor, true, sub)) };
}

async function recover(userId: number) {
  const [user] = await q().select().from(users).where(eq(users.id, userId));
  if (
    !user?.isActive ||
    !isPrivileged(user) ||
    !user.oidcSubject ||
    !(await nativeAccount(user.oidcSubject, config().OIDC_CLIENT_ID))
  )
    throw conflict("Choose an active, linked native administrator.");
  const enrollment = await changeIdentity(user.oidcSubject, operator("cli native recover"), "recover");
  return { userId, ...enrollment };
}

export function runNative(args: string[], io: Io) {
  return run(io, async () => {
    if (!config().IAM_NATIVE) throw conflict("Native sign-in is disabled.");
    if (args.length === 1 && args[0] === "bootstrap") {
      const input = z
        .strictObject({ email: z.email().max(254).toLowerCase() })
        .safeParse(await readJsonBody(io));
      if (!input.success) throw new UsageError("Provide the first superadmin's email in a JSON object.");
      io.out(json(await atomic(() => bootstrap(input.data.email))));
    } else if (
      args.length === 3 &&
      args[0] === "recover" &&
      args[1] === "--id" &&
      /^[1-9]\d{0,14}$/.test(args[2]!)
    ) {
      io.out(json(await atomic(() => recover(Number(args[2])))));
    } else throw new UsageError("Choose native bootstrap or native recover --id USER_ID.");
  });
}
