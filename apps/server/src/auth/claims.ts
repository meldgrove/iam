import { and, eq } from "drizzle-orm";
import { config } from "../config";
import { sessions, staffRevisions, users, type Role } from "../db/schema";
import { atomic, q } from "../db/tx";
import { record } from "../engine/audit";
import { configured, iamAccess } from "./policy";

export type Claims = Record<string, unknown>;

export function claimGroups(claims: Claims): Set<string> {
  const groups = claims[config().OIDC_GROUPS_CLAIM];
  if (!Array.isArray(groups) || !groups.every((group): group is string => typeof group === "string"))
    return new Set();
  return new Set(groups);
}

/**
 * Whether a configured group is among the claimed groups. Keycloak sends full
 * paths ("/iam/admins") when the mapper has "Full group path" on, so a name
 * without a slash also matches that top-level group ("/admins"). Security: it
 * never matches a group of that name further down, or everyone in any
 * "/team/admins" would get the role.
 */
export function groupMatches(name: string, groups: Set<string>): boolean {
  return groups.has(name) || (!name.includes("/") && groups.has(`/${name}`));
}

export function roleFromGroups(claims: Claims, allowSuperadmin = false): Role | null {
  const groups = claimGroups(claims);
  const settings = config();
  const rules: [Role, string[]][] = [
    ["superadmin", allowSuperadmin ? settings.superadminGroups : []],
    ["admin", settings.adminGroups],
    ["approver", settings.approverGroups],
    ["viewer", settings.viewerGroups],
  ];
  for (const [role, names] of rules) {
    if (names.some((name) => groupMatches(name, groups))) return role;
  }
  return null;
}

function nameOf(claims: Claims): string {
  const name =
    (typeof claims.name === "string" && claims.name) ||
    [claims.given_name, claims.family_name].filter((part) => typeof part === "string" && part).join(" ");
  return (name || "").slice(0, 200);
}

// Only called after OIDC verification. UserInfo supplies the groups and
// display name. Subject, issuer and time bounds come from the signed ID token.
// Matching by email and creating accounts at first sign-in are never allowed.
export async function userForClaims(claims: Claims, revision: string, personal = false) {
  const { sub, iss, exp, iat } = claims;
  if (typeof sub !== "string" || !sub || typeof exp !== "number" || typeof iat !== "number") return null;
  return atomic(async () => {
    const [active] = await q()
      .select()
      .from(staffRevisions)
      .where(and(eq(staffRevisions.id, revision), eq(staffRevisions.active, true)))
      .for("share");
    if (!active || !configured(active.policy) || active.policy.issuer !== iss) return null;
    const link = active.links.find((item) => item.subject === sub);
    if (!link) return null;
    const [user] = await q()
      .select()
      .from(users)
      .where(and(eq(users.id, link.userId), eq(users.oidcSubject, sub), iamAccess(personal)))
      .for("no key update");
    if (!user?.isActive) return null;
    const fromDirectory = active.policy.mode === "groups";
    if (user.roleSource !== (fromDirectory ? "provider" : "local")) return null;
    const role = fromDirectory ? roleFromGroups(claims, link.allowSuperadmin) : user.role;
    const expiresAt = new Date(
      (config().IAM_NATIVE
        ? exp
        : Math.min(exp, iat + active.policy.maxAgeSeconds, Date.now() / 1000 + active.policy.maxAgeSeconds)) *
        1000,
    );
    if (!role || !(expiresAt > new Date())) {
      if (fromDirectory)
        await q().update(users).set({ directoryExpiresAt: null }).where(eq(users.id, user.id));
      await q().delete(sessions).where(eq(sessions.userId, user.id));
      await record("user.access_denied", "Ended staff sessions after a failed directory check", {
        actor: user,
        target: { type: "user", id: user.id },
      });
      return null;
    }
    // Bundled profiles are maintained in IAM. ZITADEL adds placeholder names.
    const displayName = active.policy.bundled ? user.displayName : nameOf(claims) || user.displayName;
    const changed = role !== user.role || displayName !== user.displayName;
    if (fromDirectory || changed) {
      await q()
        .update(users)
        .set({ role, displayName, directoryExpiresAt: fromDirectory ? expiresAt : null })
        .where(eq(users.id, user.id));
    }
    if (changed) {
      if (role !== user.role) await q().delete(sessions).where(eq(sessions.userId, user.id));
      await record("user.signed_in", "Updated app user at sign-in", {
        actor: user,
        target: { type: "user", id: user.id },
        details: role !== user.role ? { role: [user.role, role] } : { fields: ["display_name"] },
      });
    }
    return { user: { ...user, role, displayName }, revision, expiresAt };
  });
}

/**
 * The user of a sign-in and the kind of session it starts. "My access" of the
 * bundled sign-in also serves staff, who verify their passkey there to add a
 * spare one. They keep a staff session, so the rest of IAM stays open to them.
 * Everyone else gets a personal session, which opens only that page.
 */
export async function userForSignIn(claims: Claims, revision: string, myAccess: boolean) {
  const staff = await userForClaims(claims, revision);
  if (staff || !myAccess || !config().IAM_BUNDLED) return staff && { ...staff, personal: false };
  const own = await userForClaims(claims, revision, true);
  return own && { ...own, personal: true };
}
