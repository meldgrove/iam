import { createHash, randomBytes } from "node:crypto";
import { challenge } from "./provider.mjs";

export const digest = (value) => createHash("sha256").update(value).digest("hex");
export const random = () => randomBytes(32).toString("base64url");

export async function provision(api, organizationId, email, name) {
  const { id } = await api("POST", "/v2/users/new", {
    organizationId,
    username: "member-" + randomBytes(12).toString("hex"),
    human: {
      profile: { givenName: name || "Meldgrove", familyName: "Member" },
      email: { email, returnCode: {} },
    },
  });
  if (!/^\d{1,32}$/.test(id)) throw new Error("Missing subject");
  const { user } = await api("GET", "/v2/users/" + id);
  if (user.userId !== id || user.details.resourceOwner !== organizationId || !user.preferredLoginName)
    throw new Error("Identity mismatch");
  return { subject: id, login: user.preferredLoginName };
}

export async function issue(db, subject, grant) {
  const code = random();
  await db.query(
    `INSERT INTO bundled_codes (subject,passkey,options,code) VALUES ($1,$2,$3,$4)
    ON CONFLICT(subject) DO UPDATE SET passkey=excluded.passkey,options=excluded.options,
    code=excluded.code,ticket=NULL,expires=excluded.expires`,
    [subject, grant.passkeyId, grant.options, digest(code)],
  );
  return code;
}

export async function initial(db, api, issuer, subject) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [subject]);
  const path = "/v2/users/" + subject + "/passkeys/_search";
  const empty = async () => {
    const { result, details } = await api("POST", path, {});
    return !result?.length && Number(details.totalResult ?? 0) === 0;
  };
  if (!(await empty())) throw new Error("Already enrolled");
  const grant = await challenge(api, issuer, subject);
  if (grant.options.excludeCredentials?.length || !(await empty())) throw new Error("Already enrolled");
  return issue(db, subject, grant);
}
