import { createHash, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { configured } from "../auth/policy";
import { activate } from "../auth/staff";
import { config } from "../config";
import {
  nativeBindings,
  nativeClients,
  nativeIdentities,
  staffRevisions,
  users,
  type StaffPolicy,
} from "../db/schema";
import { atomic, q } from "../db/tx";
import { operator, record } from "../engine/audit";
import { conflict } from "../core/errors";
import { approveIdentity, changeIdentity, isPrivileged } from "../native/enrollment";
import { nativeAccount } from "../native/directory";
import { json, readJsonBody, run, UsageError, type Io } from "./command";

function nativePolicy() {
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
  return policy;
}

async function bootstrap(email: string) {
  if (config().NODE_ENV === "production")
    throw conflict("Use bundled ZITADEL or an external OpenID Connect provider for a new installation.");
  const policy = nativePolicy();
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

// A single independent local administrator can use the same protected,
// IAM-only identity as a new installation. Never infer a person from email.
async function standalone() {
  await q().execute(sql`select pg_advisory_xact_lock(hashtext('iam.staff'))`);
  const [current] = await q()
    .select()
    .from(staffRevisions)
    .where(eq(staffRevisions.active, true))
    .for("update");
  await q().execute(sql`lock table iam_user, native_identity, native_client in exclusive mode`);
  const [user, other] = await q().select().from(users).limit(2);
  const link = current?.links[0];
  if (
    !current ||
    current.policy.mode !== "local" ||
    !link ||
    current.links.length !== 1 ||
    !user ||
    other ||
    !user.isActive ||
    user.personId !== null ||
    user.roleSource !== "local" ||
    user.role !== "superadmin" ||
    link.role !== user.role ||
    link.userId !== user.id ||
    !user.oidcSubject ||
    link.subject !== user.oidcSubject
  )
    throw conflict("Transfer requires one active, independent local superadmin with a reviewed sign-in.");
  const [identity, extra] = await q().select().from(nativeIdentities).limit(2);
  if (extra || (await q().select({ id: nativeClients.id }).from(nativeClients).limit(1)).length)
    throw conflict("Transfer is unavailable with other native identities or apps.");
  return { current, user, identity };
}

async function transfer(review?: string) {
  const to = nativePolicy();
  const { current, user, identity } = await standalone();
  if (current.policy.bundled || current.policy.native || identity || current.policy.issuer === to.issuer)
    throw conflict("Choose a new login origin for an existing external sign-in.");
  const plan = { revision: current.id, userId: user.id, email: user.email, from: current.policy, to };
  const digest = createHash("sha256")
    .update(JSON.stringify([plan, current.links, config().APP_URL]))
    .digest("hex");
  if (review === undefined) return { ...plan, review: digest };
  if (review !== digest) throw conflict("The reviewed transfer changed. Run native plan again.");

  const actor = operator("cli native apply");
  const sub = randomUUID();
  await q().update(staffRevisions).set({ active: false }).where(eq(staffRevisions.id, current.id));
  const revision = await activate(to, [{ userId: user.id, subject: sub, role: "superadmin" }], current.id);
  const enrollment = await approveIdentity({ bootstrapUserId: user.id }, actor, true, sub);
  await record("native.apply", "Transferred the independent superadmin to passkeys", {
    actor,
    target: { type: "staff_revision", id: revision },
    details: { previous: current.id, userId: user.id },
  });
  return { revision, userId: user.id, ...enrollment };
}

async function rollback(revision: string) {
  const { current, user, identity } = await standalone();
  if (
    config().IAM_NATIVE ||
    !current.policy.native ||
    current.id !== revision ||
    !current.previousId ||
    !identity ||
    identity.bootstrapUserId !== user.id ||
    identity.sub !== user.oidcSubject ||
    !identity.enabled ||
    !identity.privileged
  )
    throw conflict("Restore the former provider settings and verify the active transfer revision.");
  const [previous] = await q().select().from(staffRevisions).where(eq(staffRevisions.id, current.previousId));
  const link = previous?.links[0];
  if (
    !previous ||
    previous.policy.native ||
    previous.policy.mode !== "local" ||
    !configured(previous.policy) ||
    previous.links.length !== 1 ||
    !link ||
    link.userId !== user.id ||
    link.role !== user.role
  )
    throw conflict("The previous external mapping or provider settings do not match.");

  const actor = operator("cli native rollback");
  // Retire the transfer identity. A later transfer gets a new subject, so
  // earlier keys, browser sessions and unfinished enrollment cannot return.
  await changeIdentity(identity.sub, actor, "revoke");
  await q().delete(nativeBindings).where(eq(nativeBindings.sub, identity.sub));
  await q().delete(nativeIdentities).where(eq(nativeIdentities.sub, identity.sub));
  await q().update(staffRevisions).set({ active: false }).where(eq(staffRevisions.id, current.id));
  const restored = await activate(previous.policy, previous.links, previous.previousId);
  await record("native.rollback", "Restored the independent superadmin's external sign-in", {
    actor,
    target: { type: "staff_revision", id: restored },
    details: { previous: current.id, restored: previous.id, userId: user.id },
  });
  return { revision: restored };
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
    if (
      args.length === 3 &&
      args[0] === "rollback" &&
      args[1] === "--revision" &&
      z.uuid().safeParse(args[2]).success
    ) {
      io.out(json(await atomic(() => rollback(args[2]!))));
      return;
    }
    if (!config().IAM_NATIVE) throw conflict("Native sign-in is disabled.");
    if (args.length === 1 && args[0] === "plan") {
      io.out(json(await atomic(() => transfer())));
    } else if (
      args.length === 3 &&
      args[0] === "apply" &&
      args[1] === "--review" &&
      /^[a-f0-9]{64}$/.test(args[2]!)
    ) {
      io.out(json(await atomic(() => transfer(args[2]))));
    } else if (args.length === 1 && args[0] === "bootstrap") {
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
    } else
      throw new UsageError(
        "Choose native bootstrap, plan, apply --review HASH, rollback --revision UUID or recover --id USER_ID.",
      );
  });
}
