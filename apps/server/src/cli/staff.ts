import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { config } from "../config";
import { configured, directoryFingerprint } from "../auth/policy";
import { ROLES, sessions, staffRevisions, users, type StaffBinding, type StaffPolicy } from "../db/schema";
import { atomic, q } from "../db/tx";
import { operator, record } from "../engine/audit";
import { AppError } from "../http/errors";
import { json, readJsonBody, run, UsageError, type Io } from "./command";

const commands = z.union([
  z.tuple([z.enum(["status", "plan"])]),
  z.tuple([z.literal("apply"), z.literal("--review"), z.string().regex(/^[a-f0-9]{64}$/)]),
  z.tuple([z.literal("rollback"), z.literal("--revision"), z.uuid()]),
]);
const subject = z.string().regex(/^[\x21-\x7e]{1,255}$/);
const userId = z.int().positive();
const issuer = z
  .url({ protocol: /^https?$/ })
  .refine(
    (value) =>
      URL.canParse(value) && !/[?#]/.test(value) && !new URL(value).username && !new URL(value).password,
  );
const allowSuperadmin = z.literal(true).optional();
const mapping = z.strictObject({
  legacyIssuer: issuer.optional(),
  policy: z.strictObject({
    issuer,
    clientId: z.string().min(1),
    mode: z.enum(["local", "groups"]),
    maxAgeSeconds: z.int().min(60).max(3600),
  }),
  bootstrap: z
    .strictObject({
      email: z.email().max(254).toLowerCase(),
      subject,
      role: z.enum(["admin", "superadmin"]).optional(),
      allowSuperadmin,
    })
    .optional(),
  links: z.array(z.strictObject({ userId, subject, role: z.enum(ROLES).optional(), allowSuperadmin })),
  unassigned: z.array(userId).default([]),
});

const refused = (message: string) => new AppError(409, "staff_mapping", message);

async function roster() {
  return q()
    .select({
      id: users.id,
      email: users.email,
      role: users.role,
      roleSource: users.roleSource,
      active: users.isActive,
      personId: users.personId,
      subject: users.oidcSubject,
    })
    .from(users)
    .orderBy(users.id);
}

type Roster = Awaited<ReturnType<typeof roster>>;
async function reviewMapping(input: z.infer<typeof mapping>, people: Roster) {
  const policy = {
    ...input.policy,
    directory: input.policy.mode === "groups" ? directoryFingerprint() : null,
  };
  if (!configured(policy)) throw refused("Check the configured provider, client and administrator group.");
  if (
    (input.bootstrap?.allowSuperadmin || input.links.some((link) => link.allowSuperadmin)) &&
    (policy.mode !== "groups" || !config().superadminGroups.length)
  )
    throw refused("Only approve group superadmins with a configured superadmin group.");
  if (
    policy.mode === "groups" &&
    !config().adminGroups.length &&
    !input.bootstrap?.allowSuperadmin &&
    !input.links.some(
      (link) => link.allowSuperadmin && people.some((person) => person.id === link.userId && person.active),
    )
  )
    throw refused("Approve an active superadmin or configure an ordinary administrator group.");
  if (input.bootstrap?.role && policy.mode === "groups")
    throw refused("Group roles come only from the provider.");
  if (Boolean(input.bootstrap) !== (people.length === 0))
    throw refused("Bootstrap is required and allowed only on an empty installation.");
  const byId = new Map(people.map((person) => [person.id, person]));
  const ids = new Set([...input.links.map((link) => link.userId), ...input.unassigned]);
  if (ids.size !== input.links.length + input.unassigned.length || [...ids].some((id) => !byId.has(id)))
    throw refused("Unknown or duplicate app user.");
  if (people.some((person) => person.active && !ids.has(person.id)))
    throw refused("Map or explicitly leave unassigned every active app user.");
  const subjects = new Map(input.links.map((link) => [link.subject, link.userId]));
  const conflict = (sub: string, id: number) => subjects.has(sub) && subjects.get(sub) !== id;
  const history = await q()
    .select({ links: staffRevisions.links })
    .from(staffRevisions)
    .where(sql`${staffRevisions.policy}->>'issuer' = ${policy.issuer}`);
  // An old subject alone cannot establish that two providers differ.
  // Only the first review can attest to the former issuer.
  const [prior] = await q().select({ id: staffRevisions.id }).from(staffRevisions).limit(1);
  if (input.legacyIssuer && (prior || !people.some((person) => person.subject)))
    throw refused("The former issuer is only valid when reviewing legacy subjects for the first time.");
  const legacyIssuer = input.legacyIssuer ?? policy.issuer;
  if (
    subjects.size !== input.links.length ||
    (!prior &&
      legacyIssuer === policy.issuer &&
      people.some((p) => p.subject && conflict(p.subject, p.id))) ||
    history.some((row) => row.links.some((link) => conflict(link.subject, link.userId)))
  )
    throw refused("A provider subject is already assigned to another app user.");
  const links = input.links.map((link) => {
    const person = byId.get(link.userId)!;
    if (policy.mode === "groups" && link.role) throw refused("Group roles come only from the provider.");
    if (policy.mode === "local" && person.roleSource === "provider" && !link.role)
      throw refused("Assign an explicit local role to each former directory user.");
    if (
      policy.mode === "local" &&
      !link.role &&
      person.role === "superadmin" &&
      person.subject !== link.subject
    )
      throw refused("Assign an explicit local role when replacing a superadmin identity.");
    return { ...link, role: link.role ?? person.role };
  });
  if (
    !input.bootstrap &&
    !links.some(
      (link) =>
        byId.get(link.userId)?.active &&
        (policy.mode === "groups" || link.role === "admin" || link.role === "superadmin"),
    )
  )
    throw refused("Map an active administrator.");
  return { policy, links, legacyIssuer };
}

async function activate(policy: StaffPolicy, links: StaffBinding[], previousId?: string | null) {
  // The unique subject column stores only the live assignment. Historical
  // revisions retain the old mappings so replacement and rollback are reviewed.
  await q().update(users).set({ oidcSubject: null, directoryExpiresAt: null });
  for (const link of links) {
    await q()
      .update(users)
      .set({
        oidcSubject: link.subject,
        role: link.role,
        roleSource: policy.mode === "groups" ? "provider" : "local",
      })
      .where(eq(users.id, link.userId));
  }
  await q().delete(sessions);
  const [revision] = await q()
    .insert(staffRevisions)
    .values({ policy, links, previousId })
    .returning({ id: staffRevisions.id });
  return revision!.id;
}

export function runStaff(args: string[], io: Io) {
  return run(io, async () => {
    const parsed = commands.safeParse(args);
    if (!parsed.success)
      throw new UsageError("Choose staff status, plan, apply --review HASH or rollback --revision UUID.");
    const [command, , value] = parsed.data;
    const input =
      command === "apply" || command === "plan" ? mapping.safeParse(await readJsonBody(io)) : null;
    if (input && !input.success)
      throw new UsageError("Invalid staff mapping. Check the policy and each user ID and subject.");
    const result = await atomic(async () => {
      await q().execute(sql`select pg_advisory_xact_lock(hashtext('iam.staff'))`);
      const [current] = await q()
        .select()
        .from(staffRevisions)
        .where(eq(staffRevisions.active, true))
        .for("update");
      if (command === "apply" || command === "rollback")
        await q().execute(sql`lock table iam_user in exclusive mode`);
      const people = await roster();
      if (command === "status")
        return {
          revision: current?.id ?? null,
          mode: current?.policy.mode ?? "locked",
          configured: current ? configured(current.policy) : false,
          people: people.map(({ subject, ...rest }) => ({
            ...rest,
            linked: Boolean(current && subject),
            allowSuperadmin: current?.links.find((link) => link.userId === rest.id)?.allowSuperadmin,
          })),
        };
      const byId = new Map(people.map((person) => [person.id, person]));
      let next;
      if (command === "rollback") {
        if (!current?.previousId || current.id !== value) throw refused("No matching policy to restore.");
        const [previous] = await q()
          .select()
          .from(staffRevisions)
          .where(eq(staffRevisions.id, current.previousId));
        if (!previous || !configured(previous.policy))
          throw refused("Restore the former provider and group settings first.");
        // A rollback may undo configuration changes but cannot designate a
        // new superadmin or resurrect a withdrawn designation.
        const elevated = (policy: StaffPolicy, link: StaffBinding) =>
          policy.mode === "groups" ? link.allowSuperadmin === true : link.role === "superadmin";
        if (
          previous.links.some(
            (link) =>
              elevated(previous.policy, link) &&
              !(
                previous.policy.issuer === current.policy.issuer &&
                current.links.some(
                  (candidate) =>
                    candidate.userId === link.userId &&
                    candidate.subject === link.subject &&
                    elevated(current.policy, candidate),
                )
              ),
          )
        )
          throw refused("Superadmin designation changed. Review a new mapping.");
        // Users omitted at cutover keep their last local role. Rollback
        // would restore those users too, even though current.links omits them.
        const assigned = new Set(current.links.map((link) => link.userId));
        const roles = [
          ...(current.policy.mode === "local" ? current.links : []),
          ...previous.links.filter((link) => !assigned.has(link.userId)),
        ];
        if (roles.some((link) => byId.get(link.userId)?.role !== link.role))
          throw refused("Local roles changed after cutover. Review a new mapping.");
        if (
          !previous.links.some(
            (link) =>
              byId.get(link.userId)?.active &&
              (previous.policy.mode === "groups" || link.role === "admin" || link.role === "superadmin"),
          )
        )
          throw refused("No active administrator in the prior mapping.");
        await q().update(staffRevisions).set({ active: false }).where(eq(staffRevisions.id, current.id));
        next = await activate(previous.policy, previous.links, previous.previousId);
      } else {
        if (!input?.success) throw new UsageError("Provide the reviewed mapping on stdin.");
        const { policy, links, legacyIssuer } = await reviewMapping(input.data, people);
        const review = createHash("sha256")
          .update(JSON.stringify({ revision: current?.id ?? null, people, input: input.data, policy }))
          .digest("hex");
        if (command === "plan")
          return {
            review,
            policy,
            bootstrap: Boolean(input.data.bootstrap),
            bootstrapAllowSuperadmin: input.data.bootstrap?.allowSuperadmin,
            bootstrapRole:
              input.data.bootstrap &&
              (policy.mode === "groups" ? "provider" : (input.data.bootstrap.role ?? "admin")),
            legacyIssuer: input.data.legacyIssuer,
            assignments: links.map((link) => ({
              userId: link.userId,
              role: policy.mode === "groups" ? "provider" : link.role,
              allowSuperadmin: link.allowSuperadmin,
            })),
            unassigned: input.data.unassigned,
          };
        if (review !== value)
          throw refused("Mapping, configuration or app users changed. Review a new plan.");
        if (current) {
          // Capture local role edits since the last apply. Rollback never
          // changes is_active or the link to a managed person.
          await q()
            .update(staffRevisions)
            .set({
              active: false,
              links: current.links.map((link) => ({
                ...link,
                role: byId.get(link.userId)?.role ?? link.role,
              })),
            })
            .where(eq(staffRevisions.id, current.id));
        } else {
          // Reserve old subjects even when their users are left unassigned
          // at upgrade. This record never authorizes sign-in or rollback.
          const legacy = people.flatMap((person) =>
            person.subject ? [{ userId: person.id, subject: person.subject, role: person.role }] : [],
          );
          if (legacy.length)
            await q()
              .insert(staffRevisions)
              .values({ active: false, policy: { ...policy, issuer: legacyIssuer }, links: legacy });
        }
        if (input.data.bootstrap) {
          const { email, subject, role = "admin" } = input.data.bootstrap;
          const [user] = await q().insert(users).values({ email, role }).returning({ id: users.id });
          links.push({
            userId: user!.id,
            subject,
            role,
            allowSuperadmin: input.data.bootstrap.allowSuperadmin,
          });
        }
        next = await activate(policy, links, current?.id);
      }
      await record(
        "staff." + command,
        command === "rollback" ? "Restored the prior staff policy" : "Applied the reviewed staff mapping",
        {
          actor: operator("cli staff " + command),
          target: { type: "staff_revision", id: next },
          details: { previous: current?.id ?? null },
        },
      );
      return { revision: next };
    });
    io.out(json(result));
  });
}
