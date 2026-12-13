import type { Role } from "../labels";
import { z } from "zod";

export const nativeScopes = ["openid", "profile", "email", "groups"] as const;
export function loopbackHost(hostname: string) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    /^127(?:\.\d{1,3}){3}$/.test(host) ||
    host === "[::1]" ||
    host === "[::]" ||
    host === "0.0.0.0" ||
    /^\[::ffff:7f/.test(host)
  );
}
const uri = z
  .string()
  .max(2048)
  .refine((value) => {
    if (!URL.canParse(value) || /[\s\\#*]/.test(value)) return false;
    const url = new URL(value);
    return (
      url.href === value &&
      !url.username &&
      !url.password &&
      !url.search &&
      !value.includes("?") &&
      (url.protocol === "https:" || (url.protocol === "http:" && loopbackHost(url.hostname)))
    );
  }, "Enter an exact HTTPS address without query or fragment.");
const rule = z.strictObject({
  source: z.enum(["profile", "team"]),
  id: z.int().positive(),
  groups: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(128)
        .regex(/^[^,\p{Cc}]+$/u),
    )
    .max(100),
});

export const nativeClientInput = z
  .strictObject({
    name: z.string().trim().min(1).max(120),
    redirectUri: uri,
    logoutUri: uri,
    backchannelUri: uri.nullable(),
    scopes: z.array(z.enum(nativeScopes)).min(1).max(nativeScopes.length),
    rules: z.array(rule).min(1).max(500),
  })
  .superRefine(({ scopes, rules }, ctx) => {
    if (!scopes.includes("openid") || new Set(scopes).size !== scopes.length)
      ctx.addIssue({
        code: "custom",
        path: ["scopes"],
        message: "Include openid and choose each scope only once.",
      });
    if (new Set(rules.map(({ source, id }) => source + id)).size !== rules.length)
      ctx.addIssue({ code: "custom", path: ["rules"], message: "Choose each profile or team only once." });
    if (!scopes.includes("groups") && rules.some((item) => item.groups.length))
      ctx.addIssue({ code: "custom", path: ["rules"], message: "Allow groups to share group names." });
  });

export type ClientInput = z.infer<typeof nativeClientInput>;
export type ClientRegistration = ClientInput & { id: string; enabled: boolean };
export type NativePerson = {
  personId: number | null;
  sub: string | null;
  name: string;
  email: string;
  enabled: boolean;
  privileged: boolean;
  own: boolean;
  protectedEnrollment: boolean;
  staff: { userId: number; role: Role; email: string; linked: boolean } | null;
};
type Option = { id: number; name: string };
export type NativeDirectory = {
  issuer: string;
  people: NativePerson[];
  profiles: Option[];
  teams: Option[];
  clients: ClientRegistration[];
};
export type Enrollment = { sub: string; code: string; expiresAt: string };
