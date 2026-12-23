import { createHmac } from "node:crypto";
import type { Impact } from "@iam/shared/api/access";
import { config } from "../config";
import { AppError, forbidden } from "../core/errors";
import { isOperator, userIdOf, type Actor } from "./audit";
import { people, type Person } from "../db/schema";
import { atomic, q } from "../db/tx";
import { signIns, membershipsOf } from "./access-groups";
import { startWorkflow } from "./lifecycle";
import { higherRoleAppUser } from "./rank";
import { fullName, hasAccess } from "./people";
import { entitledAccess, groupLabel } from "./policy";
import { aRole, groupAndRole, staffGroupsAbove } from "./staff-groups";
import { sql, type SQL } from "drizzle-orm";

export function fingerprint(value: unknown) {
  return createHmac("sha256", config().AUTH_SECRET).update(JSON.stringify(value)).digest("hex");
}

export async function overview(person: Person, apps: Awaited<ReturnType<typeof signIns>>) {
  const accounts = [...(await entitledAccess(person, { includeDisabled: true })).values()]
    .map((grant) => ({
      id: grant.connection.id,
      name: grant.connection.name,
      enabled: grant.connection.enabled,
      ids: grant.groupIds,
      groups: [...grant.groups.values()].map(groupLabel).sort(),
    }))
    .sort((a, b) => a.id - b.id);
  const signIn = apps.filter((a) => a.personId === person.id).map((a) => [a.app, ...a.groups].join(" · "));
  const memberships = (await membershipsOf(person.id)).map(
    (g) => g.name + " · " + g.via + (g.until ? " through " + g.until : ""),
  );
  const labels = [
    ...accounts.map((a) => [a.name + (a.enabled ? "" : " (off)"), ...a.groups].join(" · ")),
    ...signIn.map((a) => "Sign in · " + a),
    ...memberships.map((g) => "Group · " + g),
  ];
  return { accounts, signIn, memberships, labels };
}

// Group changes and request decisions both write direct memberships.
export async function lockPolicy() {
  await q().execute(sql`SELECT pg_advisory_xact_lock(7340116203)`);
}

// Preview by running the same write in a transaction. A review response
// rolls back the edit and audit, and cannot dispatch after-commit work.
// The confirmation repeats the comparison under the same ordered locks.
export async function reviewChange<T>(
  actor: Actor,
  key: unknown,
  review: string | undefined,
  change: () => Promise<T>,
  scope?: SQL,
  migration?: string,
) {
  return atomic(async () => {
    await lockPolicy();
    const roster = await q().select().from(people).where(scope).orderBy(people.id).for("no key update");
    if (migration)
      await q().execute(sql`SELECT id FROM iam_user WHERE person_id IS NOT NULL ORDER BY id FOR UPDATE`);
    const read = async () => {
      const apps = await signIns();
      const result = new Map<number, Awaited<ReturnType<typeof overview>>>();
      for (const person of roster) result.set(person.id, await overview(person, apps));
      return result;
    };
    const approvals = migration
      ? (
          await q().execute<{ person_id: number; groups: string[] }>(sql`
     SELECT u.person_id,a.groups FROM bundled_assignments a JOIN iam_user u ON u.oidc_subject=a.subject
     WHERE u.person_id IS NOT NULL AND a.app=${migration} ORDER BY u.person_id`)
        ).rows
      : [];
    const before = await read();
    for (const approval of approvals) {
      before
        .get(approval.person_id)
        ?.labels.push(["Individual approval · " + migration, ...approval.groups].join(" · "));
    }
    const staffGroups = isOperator(actor) ? [] : [...(await staffGroupsAbove(actor)).values()];
    const value = await change();
    const after = await read();
    const changes: Impact["changes"] = [];
    const jobs = new Map<number, number[]>();
    for (const person of roster) {
      const old = before.get(person.id)!;
      const next = after.get(person.id)!;
      if (JSON.stringify(old) === JSON.stringify(next)) continue;
      if (!isOperator(actor) && (await higherRoleAppUser(person, actor)))
        throw forbidden(
          "A person affected by this change has a higher IAM role. Ask a superadmin to apply it.",
        );
      // A new account can activate a group of one of the person's teams. Nothing
      // starts now for someone planned, and the schedule applies it without an actor.
      const gained = staffGroups.find((group) => {
        const holds = (access: typeof next) =>
          access.accounts.some((a) => a.id === group.connectionId && a.ids.includes(group.externalId));
        return holds(next) && !holds(old);
      });
      if (gained)
        throw forbidden(
          `Only ${aRole(gained.role)} can apply this change: it gives ${fullName(person)} ${groupAndRole(gained)}.`,
        );
      const ids = [...new Set([...old.accounts, ...next.accounts].map((a) => a.id))];
      const apply: string[] = [];
      const changed: number[] = [];
      if (hasAccess(person))
        for (const id of ids) {
          const left = old.accounts.find((a) => a.id === id);
          const right = next.accounts.find((a) => a.id === id);
          if (JSON.stringify(left) === JSON.stringify(right)) continue;
          if (!left && !right?.enabled) continue;
          changed.push(id);
          apply.push(right ? "Update " + right.name : "Remove account access at " + left!.name);
        }
      if (changed.length) jobs.set(person.id, changed);
      changes.push({
        id: person.id,
        name: fullName(person) + " (" + person.status + ")",
        before: old.labels,
        after: next.labels,
        apply,
      });
    }
    const identities = roster.map((p) => [p.id, p.workEmail, p.username, p.personalEmail, p.status]);
    const digest = fingerprint([userIdOf(actor), key, identities, changes, [...before], [...after]]);
    if ((migration || changes.length || review) && digest !== review)
      throw new AppError(
        409,
        "review_access",
        review ? "Access changed. Review again." : "Review the affected people.",
        undefined,
        { review: digest, changes },
      );
    for (const [id, connections] of jobs)
      await startWorkflow(id, "access_update", {
        actor,
        connections,
        reason: "Confirmed access policy change",
      });
    return value;
  });
}
