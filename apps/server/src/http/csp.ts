import { NONCE } from "hono/secure-headers";

/**
 * The style sources of the Content-Security-Policy: no `'unsafe-inline'` — the
 * styles the web app writes at runtime are allowed one by one.
 *
 * - `'nonce-…'`: a nonce of each response (Hono's `NONCE`), sent in the CSP
 *   header and written into `index.html` (static.ts). The web app copies it to
 *   `window.__webpack_nonce__` (main.tsx), which Radix's scroll lock
 *   (react-remove-scroll) sets on the `<style>` elements it writes while a
 *   dialog is open; their CSS names the scroll bar's width, measured at
 *   runtime, so a hash cannot allow it.
 * - the hash of sonner's styles: the toasts write one `<style>` element with
 *   a text fixed by their package; `app.test.ts` recomputes it from the
 *   installed sonner, so bumping sonner fails that test until it is updated.
 * - the hash of the empty text: sonner inserts its `<style>` element empty
 *   and fills it afterwards. An empty style applies nothing, and filling it
 *   is checked against the sources again.
 */
export const SONNER_STYLE_HASH = "'sha256-StEaX+se6YS7pqjzrzMIA0KaX9zF/8zAhvQXZAe5epY='";

export const EMPTY_STYLE_HASH = "'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='";

// The static SVG only needs its own dark-mode rule. Keep the page policy unchanged.
const FAVICON_STYLE_HASH = "'sha256-Oe3aoh+SKAN2qnMzJFadDSazRh3CrQ3QkcZ/JFTS35w='";
const responseStyle: typeof NONCE = (c, directive) =>
  c.req.path === "/favicon.svg" ? FAVICON_STYLE_HASH : NONCE(c, directive);

export function styleSources() {
  return ["'self'", responseStyle, SONNER_STYLE_HASH, EMPTY_STYLE_HASH];
}
