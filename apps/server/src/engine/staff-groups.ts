import { and, asc, eq, inArray } from "drizzle-orm";
import { ROLE_LABELS, ROLE_RANK } from "@iam/shared/labels";
import { roleFromGroups } from "../auth/claims";
import { activePolicy } from "../auth/policy";
import { config } from "../config";
import {
  accessProfiles,
  connections,
  profileGrantGroups,
  profileGrants,
  providerGroups,
  teamGroups,
  teams,
  type Connection,
  type ProviderGroup,
  type Role,
  type User,
} from "../db/schema";
import { q } from "../db/tx";
import { groupLabel, type Grant } from "./policy";

/**
 * Groups that give a role in this app.
 *
 * In groups mode the sign-in provider's groups decide the role at the next
 * sign-in. When this app also manages that provider's groups, a team or
 * profile can hold such a group, and whoever assigns it hands out the role.
 * Nobody may hand out a role above their own: not by putting the group into a
 * team or profile, not by assigning one, not by turning an assignment into
 * access at that connection, not by changing whose account it reaches, and not
 * by starting the workflow that applies it. The schedule and the people import
 * have no actor, so what they apply was checked when somebody saved it. Local
 * and native sign-in keep roles here; no group gives one.
 */

type StaffGroup = { connectionId: number; externalId: string; label: string; role: Role };

/** "an admin" */
export function aRole(role: Role): string {
  const noun = ROLE_LABELS[role].toLowerCase();
  return `${"aeiou".includes(noun.slice(0, 1)) ? "an" : "a"} ${noun}`;
}

/** "the group /iam/admins, whose members are admins of this app" */
export function groupAndRole(group: Pick<StaffGroup, "label" | "role">): string {
  return `the group ${group.label}, whose members are ${ROLE_LABELS[group.role].toLowerCase()}s of this app`;
}

const above = (role: Role, actor: Pick<User, "role">) =>
  (ROLE_RANK[role] ?? 0) > (ROLE_RANK[actor.role] ?? 0);

/**
 * Whether the connection manages the provider this app signs in with. A
 * Keycloak connection often uses an internal address, so the realm decides
 * there; elsewhere the host.
 */
function managesSignIn(connection: Pick<Connection, "adapter" | "settings">): boolean {
  const issuer = URL.parse(config().oidcIssuer);
  if (!issuer) return false;
  const realm = /\/realms\/([^/]+)$/.exec(issuer.pathname)?.[1];
  if (connection.adapter === "keycloak" && realm)
    return String(connection.settings.realm ?? "").trim() === decodeURIComponent(realm);
  return URL.parse(String(connection.settings.base_url ?? "").trim())?.hostname === issuer.hostname;
}

/** The role the group gives at sign-in, whether the provider sends full paths or names. */
function roleOf(group: Pick<ProviderGroup, "path" | "name">): Role | null {
  const sent = [group.path, group.name].filter(Boolean);
  return roleFromGroups({ [config().OIDC_GROUPS_CLAIM]: sent }, true);
}

async function groupsDecideRoles(): Promise<boolean> {
  return (await activePolicy())?.policy.mode === "groups";
}

/**
 * The groups that give a role above the actor's, also those of a connection
 * that is off and those the last import missed: both can come back.
 */
export async function staffGroupsAbove(actor: Pick<User, "role">): Promise<Map<number, StaffGroup>> {
  const result = new Map<number, StaffGroup>();
  if (!(await groupsDecideRoles())) return result;
  const signIn = (await q().select().from(connections)).filter(managesSignIn).map((row) => row.id);
  if (signIn.length === 0) return result;
  const groups = await q()
    .select()
    .from(providerGroups)
    .where(inArray(providerGroups.connectionId, signIn))
    .orderBy(asc(providerGroups.path), asc(providerGroups.name), asc(providerGroups.id));
  for (const group of groups) {
    const role = roleOf(group);
    if (role !== null && above(role, actor)) {
      const { connectionId, externalId } = group;
      result.set(group.id, { connectionId, externalId, label: groupLabel(group), role });
    }
  }
  return result;
}

/** The first of these groups (provider group IDs) that gives a role above the actor's. */
export async function staffGroupAmong(
  groupIds: Iterable<number>,
  actor: Pick<User, "role">,
): Promise<StaffGroup | undefined> {
  const staffGroups = await staffGroupsAbove(actor);
  for (const id of groupIds) if (staffGroups.has(id)) return staffGroups.get(id);
  return undefined;
}

/** What decides a person's groups, and whose account gets them. */
type Assignment = {
  accessProfileId?: number | null;
  teamIds: number[];
  workEmail?: string | null;
  personalEmail?: string;
  username?: string;
};

/**
 * Why the actor may not save `after`, by field; empty when they may. Only
 * what changes counts: an admin may have assigned the rest on purpose.
 */
export async function refusedAssignment(
  actor: Pick<User, "role">,
  before: Assignment | null,
  after: Assignment,
): Promise<Record<string, string>> {
  const errors: Record<string, string> = {};
  const staffGroups = await staffGroupsAbove(actor);
  if (staffGroups.size === 0) return errors;
  const ids = [...staffGroups.keys()];

  const held =
    after.teamIds.length === 0
      ? []
      : (
          await q()
            .select({ team: teams, groupId: teamGroups.providerGroupId })
            .from(teamGroups)
            .innerJoin(teams, eq(teams.id, teamGroups.teamId))
            .where(and(inArray(teamGroups.teamId, after.teamIds), inArray(teamGroups.providerGroupId, ids)))
            .orderBy(asc(teams.name), asc(teamGroups.id))
        ).map(({ team, groupId }) => ({ team, group: staffGroups.get(groupId)! }));
  const added = held.find(({ team }) => !before?.teamIds.includes(team.id));
  if (added)
    errors.teamIds = `Only ${aRole(added.group.role)} can assign the team ${added.team.name}: it gives ${groupAndRole(added.group)}.`;

  const profileId = after.accessProfileId ?? null;
  const formerId = before?.accessProfileId ?? null;
  const ofProfile = await profileStaffGroup(profileId, staffGroups);
  if (profileId !== null && profileId !== formerId) {
    const [profile] = await q().select().from(accessProfiles).where(eq(accessProfiles.id, profileId));
    // A team's groups apply only where the profile gives an account.
    const applied = await grantedConnections(profileId);
    const former = await grantedConnections(formerId);
    const ofTeam = held.find(
      ({ group }) => applied.has(group.connectionId) && !former.has(group.connectionId),
    )?.group;
    const group = ofProfile ?? (added ? undefined : ofTeam);
    if (group)
      errors.accessProfileId = `Only ${aRole(group.role)} can assign the access profile ${profile?.name ?? ""} here: the person then gets ${groupAndRole(group)}.`;
  }

  // An assignment an admin made must not reach somebody else's account.
  const kept = ofProfile ?? held[0]?.group;
  if (before !== null && kept) {
    const same = (key: "workEmail" | "personalEmail" | "username") =>
      (before[key] ?? "").trim().toLowerCase() === (after[key] ?? "").trim().toLowerCase();
    for (const [key, label] of [
      ["workEmail", "work email"],
      ["personalEmail", "personal email"],
      ["username", "username"],
    ] as const) {
      if (!same(key))
        errors[key] =
          `Only ${aRole(kept.role)} can change this person's ${label}: their access includes ${groupAndRole(kept)}.`;
    }
  }
  return errors;
}

async function profileStaffGroup(
  profileId: number | null,
  staffGroups: Map<number, StaffGroup>,
): Promise<StaffGroup | undefined> {
  if (profileId === null) return undefined;
  const [row] = await q()
    .select({ groupId: profileGrantGroups.providerGroupId })
    .from(profileGrantGroups)
    .innerJoin(profileGrants, eq(profileGrants.id, profileGrantGroups.profileGrantId))
    .where(
      and(
        eq(profileGrants.profileId, profileId),
        inArray(profileGrantGroups.providerGroupId, [...staffGroups.keys()]),
      ),
    )
    .orderBy(asc(profileGrantGroups.id))
    .limit(1);
  return row && staffGroups.get(row.groupId);
}

async function grantedConnections(profileId: number | null): Promise<Set<number>> {
  if (profileId === null) return new Set();
  const rows = await q()
    .select({ connectionId: profileGrants.connectionId })
    .from(profileGrants)
    .where(eq(profileGrants.profileId, profileId));
  return new Set(rows.map((row) => row.connectionId));
}

/** The first group of these grants that gives a role above the actor's. */
export async function staffGroupIn(
  grants: Iterable<Grant>,
  actor: Pick<User, "role">,
): Promise<Pick<StaffGroup, "label" | "role"> | null> {
  if (!(await groupsDecideRoles())) return null;
  for (const grant of grants) {
    if (!managesSignIn(grant.connection)) continue;
    for (const group of grant.groups.values()) {
      const role = roleOf(group);
      if (role !== null && above(role, actor)) return { label: groupLabel(group), role };
    }
  }
  return null;
}
