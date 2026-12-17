import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../core/errors";
import { rateLimit } from "./rate-limit";

/** The rate limit on its own: a small app with a tiny limit, like the real routes use it. */
function app(limit: number) {
  const app = new Hono();
  // The real app answers an AppError this way (http/app.ts); the headers the
  // middleware set, like Retry-After, must survive into that answer.
  app.onError((error, c) => {
    if (!(error instanceof AppError)) throw error;
    return c.json({ error: { code: error.code, message: error.message } }, error.status);
  });
  app.use(
    "*",
    rateLimit({ name: "test", limit, windowSeconds: 60, keyOf: (c) => c.req.header("x-key") ?? "" }),
  );
  app.get("/", (c) => c.json({ ok: true }));
  return app;
}

describe("rate limit", () => {
  // A whole number of minutes, so a 60-second window ends exactly 60 ahead.
  beforeEach(() => vi.setSystemTime(new Date("2026-12-06T00:01:00Z")));
  afterEach(() => vi.useRealTimers());

  it("lets a key send up to the limit and answers the rest with 429 and Retry-After", async () => {
    const limited = app(2);
    const call = (key: string) => limited.request("/", { headers: { "x-key": key } });
    expect((await call("one")).status).toBe(200);
    expect((await call("one")).status).toBe(200);
    const rejected = await call("one");
    expect(rejected.status).toBe(429);
    expect(rejected.headers.get("retry-after")).toBe("60");
    expect(await (await rejected.text()).includes("Too many requests")).toBe(true);
  });

  it("counts each key on its own", async () => {
    const limited = app(1);
    const call = (key: string) => limited.request("/", { headers: { "x-key": key } });
    expect((await call("one")).status).toBe(200);
    expect((await call("two")).status).toBe(200);
    expect((await call("two")).status).toBe(429);
  });

  it("lets the same key in again after the window passed", async () => {
    const limited = app(1);
    const call = () => limited.request("/", { headers: { "x-key": "one" } });
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(429);
    vi.setSystemTime(new Date("2026-12-06T00:02:00Z"));
    expect((await call()).status).toBe(200);
  });
});
