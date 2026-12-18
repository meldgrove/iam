import type { Context, Env, MiddlewareHandler } from "hono";
import { AppError } from "../core/errors";
import { logger } from "../logger";

/**
 * Fixed-window rate limits. Counters live in the process: a restart clears
 * them, which is fine for abuse control. Count by an id, not an address:
 * behind the reverse proxy (docs/deployment.md) every client has the proxy's
 * address, so one client could use up everyone's limit.
 */

/** A rule: what to count by, how many requests per window. */
export type RateLimitRule<E extends Env> = {
  /** Names the rule in the log. */
  name: string;
  /** Requests one key may send per window. */
  limit: number;
  /** The window, in seconds. */
  windowSeconds: number;
  /** What to count by, such as an API key's id. It is logged: never personal data. */
  keyOf: (c: Context<E>) => string;
};

/** The counters of every rule made so far, so tests can start clean. */
const rules = new Set<Map<string, { slot: number; count: number }>>();

/**
 * Rejects requests beyond `limit` per `windowSeconds` per key with 429 and
 * `Retry-After` seconds until the window resets.
 */
export function rateLimit<E extends Env>(rule: RateLimitRule<E>): MiddlewareHandler<E> {
  const windowMs = rule.windowSeconds * 1000;
  // One counter per key: the window it was last used in, and the count there.
  const counters = new Map<string, { slot: number; count: number }>();
  rules.add(counters);
  return async (c, next) => {
    const slot = Math.floor(Date.now() / windowMs);
    const key = rule.keyOf(c);
    const previous = counters.get(key);
    const counter = previous && previous.slot === slot ? previous : { slot, count: 0 };
    counter.count += 1;
    counters.set(key, counter);
    // A cheap sweep, so counters of keys that stopped asking cannot pile up.
    if (counters.size > 1000) {
      for (const [stored, value] of counters) if (value.slot !== slot) counters.delete(stored);
    }
    if (counter.count > rule.limit) {
      const seconds = Math.max(1, Math.ceil(((slot + 1) * windowMs - Date.now()) / 1000));
      // Once per key and window, so a flood does not flood the log too.
      if (counter.count === rule.limit + 1) {
        logger.warn({ rule: rule.name, key, limit: rule.limit }, "requests rejected by the rate limit");
      }
      c.header("retry-after", String(seconds));
      const wait = seconds <= 60 ? "a minute" : Math.ceil(seconds / 60) + " minutes";
      throw new AppError(429, "rate_limited", "Too many requests. Try again in " + wait + ".");
    }
    await next();
  };
}

/** Tests only: forget every counter, as `resetDatabase` does for the rows. */
export function resetRateLimitsForTests() {
  for (const counters of rules) counters.clear();
}
