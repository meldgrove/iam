import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { config } from "../config";
import { users, staffRevisions, type StaffPolicy, type User } from "../db/schema";
import { q } from "../db/tx";
import { AppError } from "../core/errors";

// An identity used by another app has no IAM data access by default.
// Reuse this predicate for login, live sessions and switcher decisions.
export function iamAccess(personal = false) {
  if (personal && config().IAM_BUNDLED)
    return sql<boolean>`EXISTS (SELECT FROM bundled_accounts b
    JOIN bundled_access s USING(subject) LEFT JOIN iam_person p ON p.id=${users.personId}
    WHERE b.user_id=${users.id} AND b.subject=${users.oidcSubject} AND (${users.personId} IS NULL OR p.status='active')
    AND s.issuer=${config().oidcIssuer} AND s.client=${config().OIDC_CLIENT_ID})`;
  if (!config().IAM_BUNDLED) return undefined;
  return sql<boolean>`EXISTS (SELECT FROM bundled_accounts b
    WHERE b.user_id=${users.id} AND b.subject=${users.oidcSubject} AND b.iam_access)`;
}

// Inside an access edit, serialize reciprocal changes in the same order.
// Read approval in a separate statement so it includes any commit we waited for.
export async function lockBundledEditor(actor: User, targetId: number) {
  if (!config().IAM_BUNDLED) return;
  await q()
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.id, [actor.id, targetId]))
    .orderBy(users.id)
    .for("update");
  const [editor] = await q()
    .select({ role: users.role })
    .from(users)
    .where(and(eq(users.id, actor.id), eq(users.isActive, true), iamAccess()));
  if (editor?.role !== actor.role)
    throw new AppError(403, "forbidden", "Administrator access changed. Sign in again.");
}

// Directory rules are configured by the operator. A change requires another
// review. Losing the provider or its group configuration cannot enable local roles.
export function directoryFingerprint() {
  const settings = config();
  if (!settings.adminGroups.length && !settings.superadminGroups.length) return null;
  return createHash("sha256")
    .update(
      JSON.stringify([
        settings.OIDC_GROUPS_CLAIM,
        settings.adminGroups,
        settings.approverGroups,
        settings.viewerGroups,
        // Existing reviews stay valid until superadmin groups are configured.
        ...(settings.superadminGroups.length ? [settings.superadminGroups] : []),
      ]),
    )
    .digest("hex");
}

export function configured(policy: StaffPolicy) {
  const settings = config();
  return (
    Boolean(policy.native) === settings.IAM_NATIVE &&
    policy.bundled === (settings.IAM_BUNDLED ? settings.APP_URL : undefined) &&
    (!policy.bundled || (policy.mode === "local" && policy.maxAgeSeconds <= 900)) &&
    (!policy.native || policy.mode === "local") &&
    settings.oidcEnabled &&
    !!settings.OIDC_CLIENT_SECRET &&
    settings.OIDC_SCOPES.split(/\s+/).includes("openid") &&
    (settings.isDevelopment || policy.issuer.startsWith("https://")) &&
    policy.issuer === settings.oidcIssuerConfigured &&
    policy.clientId === settings.OIDC_CLIENT_ID &&
    (policy.mode === "local" ||
      (policy.mode === "groups" && policy.directory !== null && policy.directory === directoryFingerprint()))
  );
}

// A reviewed superadmin may not have signed in yet, or may temporarily
// lack the group. Normal admins must not be able to modify this account.
export async function protectedSuperadmin(user: Pick<User, "id" | "role" | "roleSource">) {
  if (user.role === "superadmin") return true;
  if (user.roleSource !== "provider") return false;
  const [active] = await q()
    .select({ links: staffRevisions.links })
    .from(staffRevisions)
    .where(eq(staffRevisions.active, true));
  return !!active?.links.some((link) => link.userId === user.id && link.allowSuperadmin);
}

export async function activePolicy() {
  const [active] = await q()
    .select({ id: staffRevisions.id, policy: staffRevisions.policy })
    .from(staffRevisions)
    .where(eq(staffRevisions.active, true));
  return active && configured(active.policy) ? active : null;
}

// A development shortcut must never open access to a mapped installation,
// including when its directory settings no longer match.
export async function devLoginEnabled() {
  if (config().NODE_ENV !== "development" || !config().DEV_LOGIN) return false;
  const [revision] = await q().select({ id: staffRevisions.id }).from(staffRevisions).limit(1);
  return !revision;
}
