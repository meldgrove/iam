import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AppEnv } from "./env";
import { AppError } from "../core/errors";
import { sameOrigin } from "./middleware";

/** The origin check on its own, answering an AppError as the app does (http/app.ts). */
const app = new Hono<AppEnv>();
app.onError((error, c) => {
  if (!(error instanceof AppError)) throw error;
  return c.json({ error: { code: error.code } }, error.status);
});
app.use("*", sameOrigin);
app.post("/", (c) => c.json({ ok: true }));

describe("the origin check of changes", () => {
  // Security: the only protection of session changes against cross-site
  // requests. A request that names neither its origin nor that it is
  // same-origin is refused, so browsers that send neither are covered too.
  it.each([
    ["the app's origin", { origin: "http://localhost:8000" }, 200],
    ["a same-origin request without Origin", { "sec-fetch-site": "same-origin" }, 200],
    ["another origin", { origin: "https://evil.example.invalid" }, 403],
    ["a cross-site request without Origin", { "sec-fetch-site": "cross-site" }, 403],
    ["neither header", {}, 403],
  ])("answers %s with %i", async (_name, headers: Record<string, string>, status) => {
    const response = await app.request("/", { method: "POST", headers });
    expect(response.status).toBe(status);
  });
});
