import { and, eq, type SQL } from "drizzle-orm";
import { config } from "./config";
import { configured, iamAccess } from "./auth/policy";
import { ROLES, staffRevisions, users } from "./db/schema";
import { q } from "./db/tx";

type Identity = { issuer: string; subject: string };

// Read the reviewed policy and assignment together. A cached provider role
// only counts until the last verified group claim expires, even after logout.
async function reviewed(where: SQL) {
  const [row] = await q()
    .select({ user: users, policy: staffRevisions.policy, links: staffRevisions.links })
    .from(users)
    .innerJoin(staffRevisions, eq(staffRevisions.active, true))
    .where(and(where, eq(users.isActive, true), iamAccess()));
  if (!row || !configured(row.policy)) return null;
  const { user, policy, links } = row;
  const subject = user.oidcSubject;
  const link = links.find((item) => item.userId === user.id && item.subject === subject);
  if (!subject || !ROLES.includes(user.role) || !link) return null;
  if (policy.mode === "groups") {
    if (user.role === "superadmin" && !link.allowSuperadmin) return null;
    if (user.roleSource !== "provider" || !user.directoryExpiresAt) return null;
  } else if (user.roleSource !== "local") return null;
  return {
    identity: { issuer: policy.issuer, subject },
    role: user.role,
    expiresAt: policy.mode === "groups" ? user.directoryExpiresAt : null,
    allowSuperadmin: link.allowSuperadmin,
  };
}

async function assignment(where: SQL) {
  const match = await reviewed(where);
  return match?.expiresAt && match.expiresAt <= new Date() ? null : match;
}

// Navigation only. A failed sign-in clears the expiry and prevents a recheck.
export async function expiredSwitchGroups(identity: Identity): Promise<string[]> {
  const match = await reviewed(eq(users.oidcSubject, identity.subject));
  const settings = config();
  if (
    !match?.expiresAt ||
    match.expiresAt > new Date() ||
    match.identity.issuer !== identity.issuer ||
    settings.OIDC_GROUPS_CLAIM !== "groups"
  )
    return [];
  // Mirror roleFromGroups. Only reviewed subjects can match a superadmin group.
  const groups = [
    ...(match.allowSuperadmin ? settings.superadminGroups : []),
    ...settings.adminGroups,
    ...settings.approverGroups,
    ...settings.viewerGroups,
  ];
  return groups
    .map((name) => (name.includes("/") ? name : "/" + name))
    .filter((path) => path.startsWith("/"));
}

export async function switchIdentity(userId: string): Promise<Identity | null> {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1 || String(id) !== userId) return null;
  return (await assignment(eq(users.id, id)))?.identity ?? null;
}

export async function switchAccess(identity: Identity): Promise<"superadmin" | "user" | null> {
  const match = await assignment(eq(users.oidcSubject, identity.subject));
  if (!match || match.identity.issuer !== identity.issuer) return null;
  return match.role === "superadmin" ? "superadmin" : "user";
}
