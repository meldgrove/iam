import { asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { nativeClientInput, type NativeDirectory, type NativePerson } from "@iam/shared/api/native";
import { config } from "../config";
import {
  accessProfiles,
  nativeClients,
  nativeIdentities,
  people,
  ROLES,
  teams,
  users,
  type User,
} from "../db/schema";
import { q } from "../db/tx";
import { fullName } from "../engine/people";
import type { AppEnv } from "../http/env";
import { AppError, notFound } from "../http/errors";
import { idParam, jsonBody, requireRole } from "../http/middleware";
import { disableClient, saveClient } from "./clients";
import { changeIdentity, enrollPerson, isPrivileged } from "./enrollment";
import { linkStaff } from "./link";
import { freshNativeSession } from "./session";

const router = new Hono<AppEnv>();

router.use("*", async (c, next) => {
  if (!config().IAM_NATIVE) throw notFound();
  requireRole(c, "admin");
  if (c.req.method !== "GET" && !(await freshNativeSession(c)))
    throw new AppError(403, "native_reauth", "Verify your passkey again.");
  await next();
});

async function directory(actor: User): Promise<NativeDirectory> {
  const superadmin = actor.role === "superadmin";
  const roster = await q().select().from(users);
  const identities = await q()
    .select({
      sub: nativeIdentities.sub,
      personId: nativeIdentities.personId,
      bootstrapUserId: nativeIdentities.bootstrapUserId,
      enabled: nativeIdentities.enabled,
      privileged: nativeIdentities.privileged,
    })
    .from(nativeIdentities);
  const byPerson = new Map(identities.map((item) => [item.personId, item]));
  const byUser = new Map(roster.map((user) => [user.personId, user]));
  const active = await q()
    .select({
      id: people.id,
      firstName: people.firstName,
      lastName: people.lastName,
      workEmail: people.workEmail,
    })
    .from(people)
    .where(eq(people.status, "active"))
    .orderBy(asc(people.lastName), asc(people.firstName), asc(people.id));
  const rows: NativePerson[] = [];
  function append(personId: number | null, name: string, email: string, user?: User) {
    const identity = byPerson.get(personId);
    rows.push({
      personId,
      name,
      email,
      sub: identity?.sub ?? null,
      enabled: identity?.enabled ?? false,
      privileged: !!identity?.privileged || !!(user && isPrivileged(user)),
      protectedEnrollment: !!identity?.privileged,
      own: user?.id === actor.id || (!!identity && actor.oidcSubject === identity.sub),
      staff:
        superadmin && user?.isActive
          ? { userId: user.id, email: user.email, role: user.role, linked: !!user.oidcSubject }
          : null,
    });
  }
  for (const person of active)
    append(person.id, fullName(person), person.workEmail ?? "", byUser.get(person.id));
  const initial = roster.find((user) => user.id === byPerson.get(null)?.bootstrapUserId);
  if (superadmin && initial) append(null, initial.displayName || initial.email, initial.email, initial);
  const result: NativeDirectory = {
    issuer: config().oidcIssuer,
    people: rows,
    profiles: [],
    teams: [],
    clients: [],
  };
  if (superadmin) {
    result.profiles = await q()
      .select({ id: accessProfiles.id, name: accessProfiles.name })
      .from(accessProfiles)
      .orderBy(asc(accessProfiles.name));
    result.teams = await q().select({ id: teams.id, name: teams.name }).from(teams).orderBy(asc(teams.name));
    const clients = await q()
      .select({
        id: nativeClients.id,
        registration: nativeClients.registration,
        enabled: nativeClients.enabled,
      })
      .from(nativeClients);
    result.clients = clients
      .map(({ registration, ...client }) => ({ ...registration, ...client }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  return result;
}

router.get("/", async (c) => c.json(await directory(requireRole(c, "admin"))));
const approval = z.strictObject({ verified: z.literal(true), privileged: z.boolean().default(false) });
router.post("/people/:id/enroll", async (c) => {
  const { privileged } = await jsonBody(c, approval);
  return c.json(await enrollPerson(idParam(c), requireRole(c, "admin"), privileged), 201);
});
router.post("/identities/:sub/recover", async (c) => {
  const { privileged } = await jsonBody(c, approval);
  return c.json(await changeIdentity(c.req.param("sub"), requireRole(c, "admin"), "recover", privileged));
});
router.post("/identities/:sub/revoke", async (c) => {
  await changeIdentity(c.req.param("sub"), requireRole(c, "admin"), "revoke");
  return c.json({ ok: true });
});
router.post("/identities/:sub/link", async (c) => {
  const actor = requireRole(c, "superadmin");
  const { userId, role } = await jsonBody(
    c,
    z.strictObject({ verified: z.literal(true), userId: z.int().positive(), role: z.enum(ROLES) }),
  );
  return c.json(await linkStaff(actor, c.req.param("sub"), userId, role));
});
router.post("/clients", async (c) =>
  c.json(await saveClient(requireRole(c, "superadmin"), await jsonBody(c, nativeClientInput)), 201),
);
router.put("/clients/:id", async (c) =>
  c.json(
    await saveClient(requireRole(c, "superadmin"), await jsonBody(c, nativeClientInput), c.req.param("id")),
  ),
);
router.post("/clients/:id/disable", async (c) =>
  c.json(await disableClient(requireRole(c, "superadmin"), c.req.param("id"))),
);

export default router;
