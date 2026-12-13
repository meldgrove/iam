import { randomUUID } from "node:crypto";
import type { Provider } from "oidc-provider";
import { getPool } from "../db/client";
import { logger } from "../logger";
import { digest, nativeAccount } from "./directory";
import { open, seal } from "./crypto";
import { registration } from "./store";

type Delivery = { client: string; sub: string; sid?: string };
const changeId = (client: string, sub: string) => digest(JSON.stringify([client, sub]));

// One pending subject-wide sign-out covers all reductions for this account.
// A per-browser retry has its own ID and cannot affect a different session.
async function advance(client: string, sub: string, previous: string, revision: string) {
  const endpoint = (await registration(client))?.backchannelUri;
  const id = changeId(client, sub);
  await getPool().query(
    `WITH changed AS (
       UPDATE native_binding SET revision=$4 WHERE client=$1 AND sub=$2 AND revision=$3 RETURNING sub
     ) INSERT INTO native_delivery(id,endpoint,payload)
       SELECT $5,$6,$7 FROM changed WHERE $6::text IS NOT NULL AND $3<>''
       ON CONFLICT (id) DO NOTHING`,
    [client, sub, previous, revision, id, endpoint, seal(id, { client, sub })],
  );
}

// A person can recover and sign in again before the next background check.
// Finish the old sign-out before issuing claims for the new session.
export async function watchAccess(provider: Provider, client: string, sub: string, revision: string) {
  const pool = getPool();
  const id = changeId(client, sub);
  await pool.query(
    "INSERT INTO native_binding(client,sub,revision) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
    [client, sub, revision],
  );
  const {
    rows: [state],
  } = await pool.query<{ revision: string; pending: boolean }>(
    `SELECT revision, EXISTS(SELECT 1 FROM native_delivery WHERE id=$3) AS pending
     FROM native_binding WHERE client=$1 AND sub=$2`,
    [client, sub, id],
  );
  if (!state) throw new Error("Missing access binding");
  if (state.revision === revision && !state.pending) return;
  if (state.revision !== revision) {
    if ((await nativeAccount(sub, client))?.revision !== revision) throw new Error("Access changed");
    await advance(client, sub, state.revision, revision);
  }
  await deliver(provider, id);
  const ready = await pool.query(
    `SELECT 1 FROM native_binding WHERE client=$1 AND sub=$2 AND revision=$3
     AND NOT EXISTS (SELECT 1 FROM native_delivery WHERE id=$4)`,
    [client, sub, revision, id],
  );
  if (!ready.rowCount) throw new Error("Previous sign-out pending");
}

export async function retrySignOut(endpoint: string, job: Delivery) {
  const id = randomUUID();
  await getPool().query("INSERT INTO native_delivery(id,endpoint,payload) VALUES ($1,$2,$3)", [
    id,
    endpoint,
    seal(id, job),
  ]);
}

// Compare with the last projected rights. Queue and advance together, even
// after a restart. Apps also check independently in case the push is lost.
async function reconcile() {
  const pool = getPool();
  await pool.query("DELETE FROM native_artifact WHERE expires_at<now()");
  await pool.query("DELETE FROM native_delivery WHERE created_at<now()-interval '15 minutes'");
  const { rows } = await pool.query<{ client: string; sub: string; revision: string }>(
    "SELECT * FROM native_binding WHERE revision<>''",
  );
  for (const { client, sub, revision } of rows) {
    const account = await nativeAccount(sub, client);
    if (account?.revision === revision) continue;
    await advance(client, sub, revision, account?.revision ?? "");
  }
}

async function deliver(provider: Provider, only?: string) {
  const pool = getPool();
  const { rows } = await pool.query<{ id: string; endpoint: string; payload: string }>(
    `UPDATE native_delivery
   SET next_at=now()+interval '20 seconds',attempts=attempts+1 WHERE id IN
   (SELECT id FROM native_delivery WHERE next_at<=now() AND ($1::text IS NULL OR id=$1) ORDER BY next_at LIMIT 10 FOR UPDATE SKIP LOCKED)
   RETURNING id,endpoint,payload`,
    [only ?? null],
  );
  await Promise.all(
    rows.map(async ({ id, endpoint, payload }) => {
      const job = open<Delivery>(id, payload);
      const client = await provider.Client.find(job.client);
      if (client?.backchannelLogoutUri === endpoint) {
        // oidc-provider signs the standard event. Without sid this invalidates every session for sub.
        const target = client as typeof client & {
          backchannelLogout: (sub: string, sid?: string) => Promise<void>;
        };
        try {
          await target.backchannelLogout(job.sub, job.sid);
        } catch {
          return;
        }
      }
      await pool.query("DELETE FROM native_delivery WHERE id=$1", [id]);
    }),
  );
}

export function startNotifications(provider: Provider) {
  let pending: Promise<void> | undefined;
  let previous = 0;
  const tick = () => {
    if (pending) return;
    pending = (async () => {
      if (Date.now() - previous > 30000) {
        previous = Date.now();
        await reconcile();
      }
      await deliver(provider);
    })()
      .catch(() => {
        logger.warn("Native session notification failed, will retry");
      })
      .finally(() => {
        pending = undefined;
      });
  };
  tick();
  const timer = setInterval(tick, 2500);
  return async () => {
    clearInterval(timer);
    await pending;
  };
}
