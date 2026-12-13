import { requireRole } from "../../http/middleware";
import { record } from "../../engine/audit";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { config } from "../../config";
import { getPool } from "../../db/client";
import { switchIdentity, switchAccess } from "../../switch-access";
import type { AppEnv } from "../../http/env";
import { switcher } from "./service";
function links() {
  const cfg = config();
  return switcher(
    getPool(),
    {
      app: "iam",
      origin: cfg.APP_URL,
      hub: cfg.HUB_ORIGIN,
      issuer: cfg.oidcIssuerConfigured,
      key: cfg.AUTH_SECRET,
    },
    switchAccess,
  );
}
export const switcherHooks = new Hono<AppEnv>();
switcherHooks.post("/", bodyLimit({ maxSize: 2048 }), async (c) => {
  c.header("Cache-Control", "no-store");
  if (
    c.req.header("origin") ||
    c.req.header("cookie") ||
    !c.req.header("content-type")?.startsWith("application/json")
  )
    return c.json({ ok: false }, 403);
  const result = await links().receive(
    c.req.header("x-meldgrove-origin"),
    c.req.header("x-meldgrove-destination"),
    await c.req.json().catch(() => null),
  );
  return result ? c.json(result) : c.json({ ok: false }, 403);
});
const api = new Hono<AppEnv>();
api.use("/switcher*", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  await next();
});
api.get("/switcher", async (c) => {
  const actor = requireRole(c, "viewer");
  return c.json({ applications: await links().list(await switchIdentity(String(actor.id))) });
});
api.get("/switcher/settings", async (c) => {
  requireRole(c, "superadmin");
  return c.json({ peers: await links().status() });
});
api.post("/switcher", async (c) => {
  const actor = requireRole(c, "superadmin");
  const result = await links().change(
    await switchIdentity(String(actor.id)),
    await c.req.json().catch(() => null),
  );
  if (!result) return c.json({ ok: false }, 403);
  await record("switcher." + result.action, "Hub app switcher " + result.action, { actor });
  return c.json(result);
});
export default api;
