import { Hono } from "hono";
import { and, asc, eq, ne } from "drizzle-orm";
import { userInputSchema, type UserRow } from "@iam/shared/api/iam";
import { ROLE_LABELS } from "@iam/shared/labels";
import { config } from "../config";
import { iamAccess, lockBundledEditor, protectedSuperadmin } from "../auth/policy";
import { nativeIdentities, people, sessions, users, type User } from "../db/schema";
import { atomic, q } from "../db/tx";
import type { AppEnv } from "../http/env";
import { idParam, jsonBody, requireRole } from "../http/middleware";
import { AppError, notFound, validationError } from "../http/errors";
import { record } from "../engine/audit";
import { fullName } from "../engine/people";
import { iso } from "./rows";

/** Admin › Users and roles: who may use this app, with which role. */
const router = new Hono<AppEnv>();

async function rows(where?: ReturnType<typeof eq>): Promise<UserRow[]> {
  const access = iamAccess();
  const list = await q()
    .select({ user: users, person: people, ...(access && { iamAccess: access }) })
    .from(users)
    .leftJoin(people, eq(people.id, users.personId))
    .where(where)
    .orderBy(asc(users.email));
  return list.map(({ user, person, iamAccess }) => ({
    ...(access && { iamAccess: iamAccess === true }),
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    roleSource: user.roleSource,
    isActive: user.isActive,
    linked: user.oidcSubject !== null,
    person: person ? { id: person.id, name: fullName(person) } : null,
    lastLogin: iso(user.lastLogin),
  }));
}

router.get("/users", async (c) => {
  requireRole(c, "admin");
  return c.json(await rows());
});

router.get("/users/options", async (c) => {
  requireRole(c, "admin");
  if (c.get("reserve")) return c.json({ people: [] });
  const list = await q()
    .select()
    .from(people)
    .orderBy(asc(people.lastName), asc(people.firstName), asc(people.id));
  return c.json({ people: list.map((person) => ({ id: person.id, name: fullName(person) })) });
});

router.get("/users/:id", async (c) => {
  requireRole(c, "admin");
  const [row] = await rows(eq(users.id, idParam(c)));
  if (!row) throw notFound();
  return c.json(row);
});

const FIELD_NAMES: Record<string, string> = {
  email: "email",
  displayName: "display_name",
  role: "role",
  isActive: "is_active",
  personId: "person",
};

async function saveUser(actor: User, existing: User | null, input: ReturnType<typeof userInputSchema.parse>) {
  if (
    actor.role !== "superadmin" &&
    (input.role === "superadmin" || (existing && (await protectedSuperadmin(existing))))
  ) {
    throw new AppError(403, "forbidden", "Only superadmins can manage superadmins.");
  }
  if (config().IAM_BUNDLED && existing?.oidcSubject) {
    if (
      actor.role !== "superadmin" ||
      existing.personId !== input.personId ||
      existing.email !== input.email.trim().toLowerCase()
    )
      throw new AppError(
        403,
        "bundled_link",
        "Only superadmins can manage linked accounts. Their email and person are fixed.",
      );
    if (!existing.isActive && input.isActive)
      throw new AppError(409, "bundled_recovery", "Confirm passkey recovery to reactivate this account.");
  }
  if (config().IAM_NATIVE && existing?.oidcSubject) {
    if (input.personId !== existing.personId)
      throw new AppError(409, "native_link", "A linked native identity cannot be moved to another person.");
    if ((input.role === "admin" || input.role === "superadmin") && input.role !== existing.role) {
      if (actor.role !== "superadmin")
        throw new AppError(403, "forbidden", "Only superadmins can promote native administrators.");
      const [identity] = await q()
        .select({ privileged: nativeIdentities.privileged })
        .from(nativeIdentities)
        .where(eq(nativeIdentities.sub, existing.oidcSubject));
      if (!identity?.privileged)
        throw new AppError(409, "native_protection", "Require protected passkey recovery before promotion.");
    }
  }
  const email = input.email.trim().toLowerCase();
  const errors: Record<string, string> = {};
  const others = (column: typeof users.email | typeof users.personId, value: string | number) =>
    q()
      .select({ id: users.id })
      .from(users)
      .where(and(eq(column, value), existing ? ne(users.id, existing.id) : undefined))
      .limit(1);
  if ((await others(users.email, email)).length > 0) errors.email = "User with this Email already exists.";
  if (input.personId !== null) {
    const [person] = await q().select({ id: people.id }).from(people).where(eq(people.id, input.personId));
    if (!person) errors.personId = "Select a valid choice. That choice is not one of the available choices.";
    else if ((await others(users.personId, input.personId)).length > 0) {
      errors.personId = "User with this Person already exists.";
    }
  }
  if (Object.keys(errors).length > 0) throw validationError(errors);
  if (existing?.id === actor.id && (!input.isActive || input.role !== actor.role)) {
    throw new AppError(409, "own_access", "You cannot remove your own admin access.");
  }
  const values = {
    email,
    displayName: input.displayName,
    role: input.role,
    isActive: input.isActive,
    personId: input.personId,
  };
  const changed = Object.keys(FIELD_NAMES).filter((key) =>
    existing === null
      ? key !== "isActive" || !input.isActive
      : (existing[key as keyof User] ?? null) !== (values[key as keyof typeof values] ?? null),
  );
  return atomic(async () => {
    let saved: User;
    if (existing === null) {
      [saved] = (await q()
        .insert(users)
        .values({ ...values, roleSource: "local" })
        .returning()) as [User];
    } else {
      const update: Partial<User> = {};
      for (const key of changed) Object.assign(update, { [key]: values[key as keyof typeof values] });
      if (changed.includes("isActive")) update.directoryExpiresAt = null;
      if (changed.includes("role")) {
        if (existing.roleSource === "provider" && existing.oidcSubject)
          throw new AppError(409, "directory_role", "Change this role in the sign-in provider.");
        update.roleSource = "local";
      }
      // Write only the fields changed by the administrator.
      [saved] = (
        Object.keys(update).length > 0
          ? await q().update(users).set(update).where(eq(users.id, existing.id)).returning()
          : [existing]
      ) as [User];
      // Require a fresh sign-in after changes to access.
      if (!saved.isActive || changed.includes("role"))
        await q().delete(sessions).where(eq(sessions.userId, saved.id));
    }
    await record("user.saved", `Saved app user ${saved.email} (${ROLE_LABELS[saved.role]})`, {
      actor,
      target: { type: "user", id: saved.id },
      details: { fields: changed.map((key) => FIELD_NAMES[key]!).sort() },
    });
    return saved;
  });
}

router.post("/users", async (c) => {
  const actor = requireRole(c, "admin");
  const saved = await saveUser(actor, null, await jsonBody(c, userInputSchema));
  return c.json({ id: saved.id, message: `Saved ${saved.email}.` }, 201);
});

router.put("/users/:id", async (c) => {
  const actor = requireRole(c, "admin");
  const input = await jsonBody(c, userInputSchema);
  const saved = await atomic(async () => {
    await lockBundledEditor(actor, idParam(c));
    const [existing] = await q()
      .select()
      .from(users)
      .where(eq(users.id, idParam(c)))
      .for("update");
    if (!existing) throw notFound();
    return saveUser(actor, existing, input);
  });
  return c.json({ id: saved.id, message: `Saved ${saved.email}.` });
});

export default router;
