import { z } from "zod";
import type { GroupConnection, Ref } from "./iam";

const id = z.number().int().positive();
const ids = z.array(id).max(5000);
export const appName = z.enum(["crm", "helpdesk", "event", "hub"]);
export type AppName = z.infer<typeof appName>;
// Only ordinary roles with known mappings. Additional administrator
// privileges must be granted by the application separately.
export const ordinaryGroups: Record<AppName, string[]> = {
  hub: [],
  crm: ["crm-viewers", "crm-staff"],
  helpdesk: ["helpdesk-requesters"],
  event: ["event-organizers"],
};
export const groupInput = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(2000),
  requestable: z.boolean(),
  profiles: ids,
  teams: ids,
  members: z.array(z.object({ personId: id, until: z.iso.date().nullable() })).max(5000),
  accounts: z.array(z.object({ connectionId: id, groupIds: ids })).max(500),
  apps: z
    .array(
      z
        .object({ app: appName, groups: z.array(z.string()).max(50) })
        .refine(
          ({ app, groups }) =>
            new Set(groups).size === groups.length &&
            groups.every((label) => ordinaryGroups[app].includes(label)),
          "Choose ordinary app groups only.",
        ),
    )
    .max(4),
});
export type GroupInput = z.infer<typeof groupInput>;
export type AccessGroup = GroupInput & { id: number; version: string };
export type Catalog = {
  groups: AccessGroup[];
  people: Ref[];
  profiles: Ref[];
  teams: Ref[];
  connections: GroupConnection[];
  apps: { app: AppName; managed: boolean }[];
  backup: boolean;
  profileGrants: { profileId: number; connectionId: number }[];
  teamGroups: { teamId: number; connectionId: number }[];
};
export type Impact = {
  review: string;
  changes: { name: string; id: number; before: string[]; after: string[]; apply: string[] }[];
};
export type RequestRow = {
  id: number;
  group: string;
  person: string;
  personId: number;
  reason: string;
  until: string | null;
  status: string;
  permissions: string[];
  decision: string;
  review?: string;
};
export type MyAccess =
  | { name: string; bundledIssuer: string; passkeysOnly: true }
  | {
      name: string;
      bundledIssuer?: string;
      passkeysOnly?: false;
      access: string[];
      memberships: string[];
      requests: RequestRow[];
      options: (Ref & { description: string; permissions: string[] })[];
    };

export type AccountSecurity = {
  email: string;
  login: string;
  verified: boolean;
  delivery: "available" | "readOnly" | "unconfigured";
  authenticatedAt: string;
  remembered: boolean;
};

export const ownPasskey = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  label: z.string().max(80).nullable(),
  createdAt: z.iso.datetime().nullable(),
  // null means no successful sign-in yet. Missing means history is unavailable.
  lastUsedAt: z.iso.datetime().nullable().optional(),
  canRemove: z.boolean(),
});
export type OwnPasskey = z.infer<typeof ownPasskey>;
