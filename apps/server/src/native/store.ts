import { AsyncLocalStorage } from "node:async_hooks";
import type { Adapter, AdapterPayload } from "oidc-provider";
import { config } from "../config";
import { getPool } from "../db/client";
import { digest, nativeAccount, nativeClient, type NativeClient } from "./directory";
import { open, seal, signingKeys } from "./crypto";

export async function registration(id: string): Promise<NativeClient | null> {
  const c = config();
  if (id !== c.OIDC_CLIENT_ID) return nativeClient(id);
  return {
    id,
    secret: c.OIDC_CLIENT_SECRET,
    name: "IAM",
    redirectUri: c.APP_URL + "/oidc/callback/",
    logoutUri: c.APP_URL + "/login/",
    backchannelUri: c.APP_URL + "/api/auth/backchannel-logout",
    scopes: ["openid", "profile", "email", "groups"],
  };
}

async function clientMetadata(id: string): Promise<AdapterPayload | undefined> {
  const client = await registration(id);
  if (!client) return;
  return {
    client_id: id,
    client_name: client.name,
    client_secret: client.secret,
    redirect_uris: [client.redirectUri],
    post_logout_redirect_uris: [client.logoutUri],
    ...(client.backchannelUri
      ? { backchannel_logout_uri: client.backchannelUri, backchannel_logout_session_required: true }
      : {}),
    grant_types: ["authorization_code"],
    response_types: ["code"],
    scope: client.scopes.join(" "),
    require_auth_time: true,
    token_endpoint_auth_method: "client_secret_post",
    // The first key signs, so changing it also changes the algorithm.
    id_token_signed_response_alg: signingKeys()[0]!.alg,
  };
}

type Artifact = { id: string; payload: string; consumed_at: Date | null };
type Envelope = { payload: AdapterPayload; revision?: string };
export const revisions = new AsyncLocalStorage<Map<string, string>>();

// A login in flight must not cross a recovery, even when the subject is still active.
function subject(payload: AdapterPayload) {
  const p = payload as AdapterPayload & {
    result?: { login?: { accountId?: string } };
    session?: { accountId?: string };
  };
  return p.result?.login?.accountId ?? p.accountId ?? p.session?.accountId;
}
function decode(model: string, row: Artifact) {
  return open<Envelope>(model + ":" + row.id, row.payload);
}

export class Store implements Adapter {
  constructor(private model: string) {}
  async upsert(id: string, payload: AdapterPayload, expiresIn?: number) {
    const key = digest(id);
    const sub = subject(payload);
    const revision = sub ? (await nativeAccount(sub))?.revision : undefined;
    const previous = sub && revisions.getStore()?.get(sub);
    if (sub && (!revision || (previous && previous !== revision))) throw new Error("Identity changed");
    const lifetime = Math.min(
      expiresIn ?? 43200,
      payload.loginTs ? payload.loginTs + 43200 - Date.now() / 1000 : 43200,
    );
    await getPool().query(
      `INSERT INTO native_artifact(model,id,payload,expires_at,uid,grant_id,sub)
     VALUES($1,$2,$3,now()+$4*interval '1 second',$5,$6,$7)
     ON CONFLICT(model,id) DO UPDATE SET payload=EXCLUDED.payload,expires_at=EXCLUDED.expires_at,
       uid=EXCLUDED.uid,grant_id=EXCLUDED.grant_id,sub=EXCLUDED.sub`,
      [
        this.model,
        key,
        seal(this.model + ":" + key, { payload, revision }),
        lifetime,
        payload.uid && digest(payload.uid),
        payload.grantId && digest(payload.grantId),
        sub,
      ],
    );
  }
  private async read(field: "uid" | "id", id: string) {
    const {
      rows: [row],
    } = await getPool().query<Artifact>(
      "SELECT id,payload,consumed_at FROM native_artifact WHERE model=$1 AND " +
        field +
        "=$2 AND expires_at>now()",
      [this.model, digest(id)],
    );
    if (!row) return;
    const { payload, revision } = decode(this.model, row);
    const sub = subject(payload);
    if (sub) {
      if (!revision || (await nativeAccount(sub))?.revision !== revision) return;
      revisions.getStore()?.set(sub, revision);
    }
    // Looking up a grant before consent can leave an empty client entry.
    // On browser logout oidc-provider would send it an account-wide event.
    if (this.model === "Session" && payload.authorizations) {
      for (const [client, authorization] of Object.entries(payload.authorizations)) {
        if (Object.keys(authorization).length === 0) delete payload.authorizations[client];
      }
    }
    if (row.consumed_at) payload.consumed = Math.floor(row.consumed_at.getTime() / 1000);
    return payload;
  }
  async find(id: string) {
    return this.model === "Client" ? clientMetadata(id) : this.read("id", id);
  }
  async findByUid(uid: string) {
    return this.read("uid", uid);
  }
  async findByUserCode() {
    return undefined;
  }
  async destroy(id: string) {
    await getPool().query("DELETE FROM native_artifact WHERE model=$1 AND id=$2", [this.model, digest(id)]);
  }
  async consume(id: string) {
    const { rowCount } = await getPool().query(
      "UPDATE native_artifact SET consumed_at=now() WHERE model=$1 AND id=$2 AND consumed_at IS NULL AND expires_at>now()",
      [this.model, digest(id)],
    );
    if (rowCount !== 1) throw new Error("Code expired or already used");
  }
  async revokeByGrantId(id: string) {
    await getPool().query("DELETE FROM native_artifact WHERE grant_id=$1", [digest(id)]);
  }
}

export async function browserActive(sub: string, client: string, sid: string) {
  const { rows } = await getPool().query<Artifact>(
    "SELECT id,payload FROM native_artifact WHERE model='Session' AND sub=$1 AND expires_at>now()",
    [sub],
  );
  const current = await nativeAccount(sub);
  return (
    !!current &&
    rows.some((row) => {
      const { payload, revision } = decode("Session", row);
      return revision === current.revision && payload.authorizations?.[client]?.sid === sid;
    })
  );
}
