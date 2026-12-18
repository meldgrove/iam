import { createHash, randomBytes } from "node:crypto";
import { challenge, passkeyIds, providerId, verifiedPasskey } from "./provider.mjs";

export const digest = (value) => createHash("sha256").update(value).digest("hex");
export const random = () => randomBytes(32).toString("base64url");

async function readLogin(api, organizationId, subject, email) {
  if (!/^\d{1,32}$/.test(subject)) throw new Error("Missing subject");
  const { user } = await api("GET", "/v2/users/" + subject);
  if (
    user.userId !== subject ||
    user.details.resourceOwner !== organizationId ||
    user.human?.email?.email !== email ||
    !user.username ||
    user.preferredLoginName !== user.username
  )
    throw new Error("Identity mismatch");
  return user.username;
}

export async function provision(api, organizationId, email, name, { pending = false } = {}) {
  // ZITADEL requires both parts. Keep the display name explicit so a
  // single name never picks up the placeholder surname in the OIDC name.
  const displayName = name.trim() || "Meldgrove Member";
  const [givenName, ...family] = displayName.split(/\s+/);
  // Keep the address free until IAM has durably saved the member's subject.
  // A lost create response must never force a lookup or a link by email.
  const login = pending ? "member-" + randomBytes(12).toString("hex") : email;
  const { id } = await api("POST", "/v2/users/new", {
    organizationId,
    username: login,
    human: {
      profile: { givenName, familyName: family.join(" ") || "Member", displayName },
      email: { email, returnCode: {} },
    },
  });
  if ((await readLogin(api, organizationId, id, email)) !== login) throw new Error("Unexpected login");
  return { subject: id, login };
}

// Also handles a retry after the provider accepted a rename but IAM lost
// the reply. Only change the generated name on the exact saved identity.
export async function useEmailLogin(api, organizationId, { subject, login, email }) {
  const current = await readLogin(api, organizationId, subject, email);
  if (current !== email) {
    if (current !== login || !/^member-[a-f0-9]{24}$/.test(login)) throw new Error("Unexpected login");
    await api("PATCH", "/v2/users/" + subject, { username: email, human: {} });
    if ((await readLogin(api, organizationId, subject, email)) !== email)
      throw new Error("Login change not confirmed");
  }
  return { subject, login: email };
}

export async function issue(db, subject, grant, ownerSession = null) {
  const code = random();
  await db.query(
    `INSERT INTO bundled_codes (subject,passkey,options,code,owner_session) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT(subject) DO UPDATE SET passkey=excluded.passkey,options=excluded.options,
    code=excluded.code,ticket=NULL,expires=excluded.expires,owner_session=excluded.owner_session`,
    [subject, grant.passkeyId, grant.options, digest(code), ownerSession],
  );
  return code;
}

// Any signed-in person can ask for a spare passkey, and each request holds a
// database connection while it waits for the account's lock. Run one per
// account at a time and a few in total. The rest are refused at once.
export function limited(total) {
  const running = new Set();
  return async (key, run) => {
    if (running.has(key) || running.size >= total)
      throw Object.assign(new Error("Busy"), { code: "Too many requests" });
    running.add(key);
    try {
      return await run();
    } finally {
      running.delete(key);
    }
  };
}

// Recheck the exact IAM and provider sessions under the same subject lock
// as enrollment and recovery. Only reads and a new signed assertion can
// use the normal lifetime. Adding a key or changing a label needs recent SSO.
export async function keyOwner(db, api, issuer, client, session, subject, fresh) {
  if (typeof subject !== "string" || !/^\d{1,32}$/.test(subject)) return { denied: "iam" };
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [subject]);
  const ownerSession = digest(session);
  const {
    rows: [owner],
  } = await db.query("SELECT * FROM bundled_key_owner($1,$2)", [ownerSession, subject]);
  if (!owner || owner.issuer !== issuer || owner.client !== client) return { denied: "iam" };
  const { iss, sub, sid } = JSON.parse(Buffer.from(owner.claims, "base64url").toString());
  if (iss !== issuer || sub !== subject || typeof sid !== "string" || !/^\d{1,32}$/.test(sid))
    return { denied: "iam" };
  if ((fresh && !owner.recent) || !(await verifiedPasskey(api, sid, sub, fresh ? 300_000 : 43_200_000)))
    return { denied: "passkey" };
  return { ownerSession };
}

export async function additional(db, api, issuer, client, session, subject) {
  const { denied, ownerSession } = await keyOwner(db, api, issuer, client, session, subject, true);
  if (denied) return { denied };
  const keys = await passkeyIds(api, subject);
  if (!keys.length) return { denied: "missing" };
  if (keys.length >= 10) return { denied: "limit" };
  const grant = await challenge(api, issuer, subject);
  // Exclusions come from registration state, which may be ahead of search.
  if (keys.includes(grant.passkeyId) || grant.options.excludeCredentials?.length !== keys.length)
    return { denied: "changed" };
  return { code: await issue(db, subject, grant, ownerSession) };
}

export async function initial(db, api, issuer, subject) {
  const path = "/v2/users/" + providerId(subject) + "/passkeys/_search";
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [subject]);
  const empty = async () => {
    const { result, details } = await api("POST", path, {});
    return !result?.length && Number(details.totalResult ?? 0) === 0;
  };
  if (!(await empty())) throw new Error("Already enrolled");
  const grant = await challenge(api, issuer, subject);
  if (grant.options.excludeCredentials?.length || !(await empty())) throw new Error("Already enrolled");
  return issue(db, subject, grant);
}
