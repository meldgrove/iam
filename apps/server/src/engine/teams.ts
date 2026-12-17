import { and, asc, eq, inArray, isNotNull, ne, notInArray, sql } from "drizzle-orm";
import { AdapterError, externalAccount } from "../adapters/base";
import { SecretUnreadable } from "../core/crypto";
import {
  accounts,
  connections,
  people,
  personTeams,
  providerGroups,
  teamGroups,
  teams,
  type Connection,
  type Person,
  type ProviderGroup,
  type Team,
} from "../db/schema";
import { atomic, q } from "../db/tx";
import { record, type Actor, type AuditActor } from "./audit";
import { buildAdapter } from "./connections";
import { fullName, lockPerson } from "./people";

/**
 * Teams and their members.
 *
 * A person can be in several teams. Teams are made by hand, or from groups:
 * a connection's Teams setting names a group path, and the group import makes
 * a team of each group directly below it, keeps the team's name in step with
 * the group's and keeps that group among the team's groups. Members of a team
 * join its groups like any team's (src/engine/policy.ts).
 */

export type TeamRef = { id: number; name: string };

/** The teams of each person, by name. */
export async function teamsOf(personIds: number[]): Promise<Map<number, TeamRef[]>> {
  const result = new Map<number, TeamRef[]>();
  if (personIds.length === 0) return result;
  const rows = await q()
    .select({ personId: personTeams.personId, id: teams.id, name: teams.name })
    .from(personTeams)
    .innerJoin(teams, eq(teams.id, personTeams.teamId))
    .where(inArray(personTeams.personId, personIds))
    .orderBy(asc(teams.name), asc(teams.id));
  for (const { personId, id, name } of rows) {
    const list = result.get(personId) ?? [];
    list.push({ id, name });
    result.set(personId, list);
  }
  return result;
}

/** Team names for a list: "Design, Product"; null for none. */
export function teamNames(refs: TeamRef[] | undefined): string | null {
  return refs && refs.length > 0 ? refs.map((ref) => ref.name).join(", ") : null;
}

export async function teamIdsOf(personId: number): Promise<number[]> {
  return ((await teamsOf([personId])).get(personId) ?? []).map((team) => team.id);
}

/** Puts the person in exactly these teams (call inside a transaction). Returns whether that changed anything. */
export async function setTeams(personId: number, teamIds: number[]): Promise<boolean> {
  const wanted = [...new Set(teamIds)];
  const removed = await q()
    .delete(personTeams)
    .where(
      and(
        eq(personTeams.personId, personId),
        wanted.length > 0 ? notInArray(personTeams.teamId, wanted) : undefined,
      ),
    )
    .returning({ id: personTeams.id });
  const added =
    wanted.length === 0
      ? []
      : await q()
          .insert(personTeams)
          .values(wanted.map((teamId) => ({ personId, teamId })))
          .onConflictDoNothing()
          .returning({ id: personTeams.id });
  return removed.length > 0 || added.length > 0;
}

/** Adds the person to a team. Returns whether they were not in it yet. */
export async function addToTeam(personId: number, teamId: number): Promise<boolean> {
  const added = await q()
    .insert(personTeams)
    .values({ personId, teamId })
    .onConflictDoNothing()
    .returning({ id: personTeams.id });
  return added.length > 0;
}

/**
 * The teams the person is not in whose name is the department the people
 * import read: a suggestion an approver confirms.
 */
export async function suggestedTeams(person: Pick<Person, "id" | "department">): Promise<TeamRef[]> {
  const department = person.department.trim();
  if (!department) return [];
  const rows = await q()
    .select({ id: teams.id, name: teams.name })
    .from(teams)
    .where(sql`lower(${teams.name}) = lower(${department})`)
    .orderBy(asc(teams.name));
  const current = new Set(await teamIdsOf(person.id));
  return rows.filter((team) => !current.has(team.id));
}

/** The groups directly below a group path: `/teams/Design` is below `/teams`, `/teams/Design/UX` is not. */
export function directlyBelow(group: Pick<ProviderGroup, "path">, root: string): boolean {
  if (!root || !group.path.startsWith(`${root}/`)) return false;
  const rest = group.path.slice(root.length + 1);
  return rest !== "" && !rest.includes("/");
}

/**
 * Makes a team of each group of the connection directly below `root`, as
 * the group import saved them. A team made by hand with the group's name
 * becomes the group's team. Never deletes a team: the team of a group that
 * is gone keeps its members, and its group shows as missing.
 */
export async function teamsFromGroups(
  connection: Connection,
  root: string,
  actor: AuditActor,
): Promise<{ created: number; renamed: number; linked: number; conflicts: string[] }> {
  const summary = { created: 0, renamed: 0, linked: 0, conflicts: [] as string[] };
  if (!root) return summary;
  const groups = (
    await q()
      .select()
      .from(providerGroups)
      .where(and(eq(providerGroups.connectionId, connection.id), eq(providerGroups.missing, false)))
      .orderBy(asc(providerGroups.path), asc(providerGroups.id))
  ).filter((group) => directlyBelow(group, root));
  for (const group of groups) {
    await atomic(async () => {
      const name = group.name.slice(0, 200);
      const [own] = await q().select().from(teams).where(eq(teams.sourceGroupId, group.id));
      const [named] = await q()
        .select()
        .from(teams)
        .where(and(eq(teams.name, name), own ? ne(teams.id, own.id) : undefined));
      let team: Team;
      if (own) {
        team = own;
        if (own.name !== name) {
          if (named) {
            summary.conflicts.push(name);
          } else {
            await q().update(teams).set({ name }).where(eq(teams.id, own.id));
            summary.renamed += 1;
            await record("team.saved", `Renamed team ${own.name} to ${name}, as its group`, {
              actor,
              target: { type: "team", id: own.id },
              details: { group: group.path },
            });
          }
        }
      } else if (named && named.sourceGroupId === null) {
        team = named;
        await q().update(teams).set({ sourceGroupId: group.id }).where(eq(teams.id, named.id));
        summary.linked += 1;
        await record("team.saved", `Team ${name} now comes from the group ${group.path}`, {
          actor,
          target: { type: "team", id: named.id },
          details: { group: group.path },
        });
      } else if (named) {
        // Another group's team has the name.
        summary.conflicts.push(name);
        return;
      } else {
        const [created] = await q().insert(teams).values({ name, sourceGroupId: group.id }).returning();
        team = created!;
        summary.created += 1;
        await record("team.saved", `Made team ${name} from the group ${group.path}`, {
          actor,
          target: { type: "team", id: team.id },
          details: { group: group.path },
        });
      }
      await q()
        .insert(teamGroups)
        .values({ teamId: team.id, providerGroupId: group.id })
        .onConflictDoNothing();
    });
  }
  return summary;
}

export type TakeMembersSummary = {
  teams: number;
  accounts: number;
  added: { team: string; people: number }[];
  /** Accounts whose groups could not be read, with the reason. */
  failed: { connection: string; error: string }[];
};

/**
 * Puts people in the teams made from groups their account is in now, at
 * each connection with such teams. Only adds: nobody leaves a team. Reads
 * the connected app, changes nothing there. For the start, when the groups
 * already have members.
 */
export async function takeMembersFromGroups(actor: Actor): Promise<TakeMembersSummary> {
  const sourced = await q()
    .select({ team: teams, group: providerGroups, connection: connections })
    .from(teams)
    .innerJoin(providerGroups, eq(providerGroups.id, teams.sourceGroupId))
    .innerJoin(connections, eq(connections.id, providerGroups.connectionId))
    .where(and(isNotNull(teams.sourceGroupId), eq(providerGroups.missing, false)))
    .orderBy(asc(connections.name), asc(teams.name));
  const summary: TakeMembersSummary = { teams: sourced.length, accounts: 0, added: [], failed: [] };
  const added = new Map<number, { team: string; people: number }>();
  const byConnection = new Map<number, typeof sourced>();
  for (const row of sourced) {
    byConnection.set(row.connection.id, [...(byConnection.get(row.connection.id) ?? []), row]);
  }
  for (const rows of byConnection.values()) {
    const connection = rows[0]!.connection;
    const linked = await q()
      .select({ account: accounts, person: people })
      .from(accounts)
      .innerJoin(people, eq(people.id, accounts.personId))
      .where(
        and(
          eq(accounts.connectionId, connection.id),
          ne(accounts.externalId, ""),
          ne(accounts.status, "missing"),
          ne(people.status, "archived"),
        ),
      )
      .orderBy(asc(people.lastName), asc(people.firstName), asc(people.id));
    let adapter;
    try {
      adapter = buildAdapter(connection);
    } catch (error) {
      if (error instanceof SecretUnreadable) {
        summary.failed.push({ connection: connection.name, error: error.message });
        continue;
      }
      throw error;
    }
    for (const { account, person } of linked) {
      let groups: Set<string>;
      try {
        groups = await adapter.accountGroups(externalAccount(account.externalId));
      } catch (error) {
        if (error instanceof AdapterError) {
          summary.failed.push({ connection: connection.name, error: error.message });
          continue;
        }
        throw error;
      }
      summary.accounts += 1;
      for (const { team, group } of rows) {
        if (!groups.has(group.externalId)) continue;
        await atomic(async () => {
          // An edit checks and replaces memberships under the same lock.
          await lockPerson(person.id);
          if (!(await addToTeam(person.id, team.id))) return;
          const count = added.get(team.id) ?? { team: team.name, people: 0 };
          count.people += 1;
          added.set(team.id, count);
          await record(
            "person.updated",
            `Added ${fullName(person)} to team ${team.name}, as in ${group.path}`,
            {
              actor,
              personId: person.id,
              target: { type: "person", id: person.id },
              details: { changes: { teams: ["", team.name] } },
            },
          );
        });
      }
    }
  }
  summary.added = [...added.values()];
  return summary;
}
