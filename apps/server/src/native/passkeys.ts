import { randomBytes } from "node:crypto";
import {
  generateRegistrationOptions,
  generateAuthenticationOptions,
  verifyRegistrationResponse,
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { COSEALG } from "@simplewebauthn/server/helpers";
import { eq } from "drizzle-orm";
import { config } from "../config";
import { getPool } from "../db/client";
import { atomic, q } from "../db/tx";
import { nativeCredentials, nativeIdentities } from "../db/schema";
import { record } from "../engine/audit";
import { consumeEnrollment, digest, nativeAccount, type NativeAccount } from "./directory";
import { open, seal } from "./crypto";
import { revisions } from "./store";

// Some passkey managers can create an ML-DSA key but fail to sign with it.
// Keep registration independent of the runtime's algorithm preferences.
const supportedAlgorithmIDs = [COSEALG.ES256, COSEALG.EdDSA, COSEALG.RS256, COSEALG.ES384];

const rp = () => new URL(config().oidcIssuer).hostname;
type Proof = Pick<NativeAccount, "sub" | "revision">;
type Ceremony = { path: string; challenge: string; proof?: Proof };
type Credential = { key: string; counter: number };

async function issue(options: { challenge: string }, path: string, proof?: Proof) {
  const token = randomBytes(32).toString("base64url");
  const id = digest(token);
  await getPool().query(
    "INSERT INTO native_artifact(model,id,payload,expires_at) VALUES('Passkey',$1,$2,now()+interval '2 minutes')",
    [id, seal("Passkey:" + id, { path, challenge: options.challenge, proof })],
  );
  return { token, options };
}

async function take(path: string, token: string) {
  const id = digest(token);
  const {
    rows: [row],
  } = await getPool().query<{ payload: string }>(
    "DELETE FROM native_artifact WHERE model='Passkey' AND id=$1 AND expires_at>now() RETURNING payload",
    [id],
  );
  if (!row) throw new Error("Challenge expired");
  const state = open<Ceremony>("Passkey:" + id, row.payload);
  if (state.path !== path) throw new Error("Challenge belongs to another request");
  return state;
}

export async function beginAuthentication(path: string) {
  return issue(
    await generateAuthenticationOptions({ rpID: rp(), userVerification: "required", timeout: 110000 }),
    path,
  );
}

async function lockActive(sub: string) {
  await q()
    .select({ sub: nativeIdentities.sub })
    .from(nativeIdentities)
    .where(eq(nativeIdentities.sub, sub))
    .for("update");
  const account = await nativeAccount(sub);
  if (!account) throw new Error("Account unavailable");
  return account;
}

export async function beginEnrollment(code: string) {
  const account = await atomic(async () => {
    const sub = await consumeEnrollment(code);
    if (!sub) throw new Error("Code unavailable");
    return lockActive(sub);
  });
  return creationOptions(account);
}

export async function creationOptions({ sub, email, name, revision }: NativeAccount) {
  const ids = await q()
    .select({ id: nativeCredentials.id })
    .from(nativeCredentials)
    .where(eq(nativeCredentials.sub, sub));
  if (ids.length >= 10) throw new Error("Too many passkeys");
  const options = await generateRegistrationOptions({
    rpName: config().NATIVE_BRAND,
    supportedAlgorithmIDs,
    rpID: rp(),
    userName: email,
    userDisplayName: name || email,
    userID: Buffer.from(sub),
    excludeCredentials: ids,
    timeout: 110000,
    attestationType: "none",
    authenticatorSelection: {
      residentKey: "required",
      requireResidentKey: true,
      userVerification: "required",
    },
  });
  return issue(options, "/enroll", { sub, revision });
}

function checks(state: Ceremony) {
  return {
    expectedRPID: rp(),
    expectedOrigin: config().oidcIssuer,
    expectedChallenge: state.challenge,
    requireUserVerification: true,
  };
}

export async function register(token: string, response: RegistrationResponseJSON) {
  const state = await take("/enroll", token);
  const proof = state.proof;
  if (!proof) throw new Error("Missing enrollment proof");
  const result = await verifyRegistrationResponse({ ...checks(state), response, supportedAlgorithmIDs });
  if (!result.verified || !result.registrationInfo.userVerified)
    throw new Error("Passkey registration failed");
  const { id, publicKey, counter } = result.registrationInfo.credential;
  await atomic(async () => {
    const account = await lockActive(proof.sub);
    if (account.revision !== proof.revision) throw new Error("Enrollment revoked");
    await q()
      .insert(nativeCredentials)
      .values({ id, sub: proof.sub, data: { key: Buffer.from(publicKey).toString("base64url"), counter } });
    await record("native.passkey_created", "Registered a passkey", {
      actorLabel: "Passkey enrollment",
      target: { type: "identity", id: proof.sub },
    });
  });
}

// The login server logs only the error name and sends the same denial for every failure.
class PasskeyRefusal extends Error {
  constructor(
    check: "MissingPasskeyHandle" | "UnknownPasskey" | "PasskeyHandleMismatch" | "InvalidAssertion",
  ) {
    super("Passkey verification failed");
    this.name = check;
  }
}

export async function authenticate(path: string, token: string, response: AuthenticationResponseJSON) {
  const state = await take(path, token);
  if (state.proof || !response.response.userHandle) throw new PasskeyRefusal("MissingPasskeyHandle");
  // Identify the owner independently of the supplied handle. Recheck the key under
  // lock after locking the identity, in the same order as recovery and revocation.
  const [owner] = await q()
    .select({ sub: nativeCredentials.sub })
    .from(nativeCredentials)
    .where(eq(nativeCredentials.id, response.id));
  if (!owner) throw new PasskeyRefusal("UnknownPasskey");
  const { sub } = owner;
  if (response.response.userHandle !== Buffer.from(sub).toString("base64url"))
    throw new PasskeyRefusal("PasskeyHandleMismatch");
  return atomic(async () => {
    const account = await lockActive(sub);
    const [key] = await q()
      .select()
      .from(nativeCredentials)
      .where(eq(nativeCredentials.id, response.id))
      .for("update");
    if (!key || key.sub !== sub) throw new PasskeyRefusal("UnknownPasskey");
    const data = key.data as Credential;
    const result = await verifyAuthenticationResponse({
      ...checks(state),
      response,
      credential: { id: key.id, publicKey: Buffer.from(data.key, "base64url"), counter: data.counter },
    }).catch(() => {
      throw new PasskeyRefusal("InvalidAssertion");
    });
    if (!result.verified || !result.authenticationInfo.userVerified)
      throw new PasskeyRefusal("InvalidAssertion");
    await q()
      .update(nativeCredentials)
      .set({ data: { ...data, counter: result.authenticationInfo.newCounter } })
      .where(eq(nativeCredentials.id, key.id));
    revisions.getStore()?.set(sub, account.revision);
    await record("native.verified", "Verified a passkey", {
      actorLabel: "Passkey sign-in",
      target: { type: "identity", id: sub },
    });
    return account;
  });
}
