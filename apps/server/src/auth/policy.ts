import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { config } from "../config";
import { staffRevisions, type StaffPolicy } from "../db/schema";
import { q } from "../db/tx";

// Directory rules are configured by the operator. A change requires another
// review. Losing the provider or its group configuration cannot enable local roles.
export function directoryFingerprint() {
  const settings = config();
  if (!settings.adminGroups.length) return null;
  return createHash("sha256")
    .update(
      JSON.stringify([
        settings.OIDC_GROUPS_CLAIM,
        settings.adminGroups,
        settings.approverGroups,
        settings.viewerGroups,
      ]),
    )
    .digest("hex");
}

export function configured(policy: StaffPolicy) {
  const settings = config();
  return (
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
