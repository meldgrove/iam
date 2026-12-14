import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app";
import { SONNER_STYLE_HASH } from "./csp";
import { resetConfigForTests, overrideConfigForTests } from "../config";

/**
 * Security: the Content-Security-Policy allows no inline styles but the ones
 * the web app writes (csp.ts). One of them is the stylesheet sonner, the web
 * app's toast library, writes into a `<style>` element when it loads. This
 * test recomputes that hash from the installed sonner package, so a bump of
 * sonner fails here until `SONNER_STYLE_HASH` in `csp.ts` is updated to the
 * hash of the styles sonner then injects.
 */
describe("the hash of sonner's injected styles", () => {
  it("matches the hash in the Content-Security-Policy", () => {
    // The web app's dependency (workspace-hoisted to the repository root).
    const dist = createRequire(import.meta.url).resolve("sonner");
    const bundled = readFileSync(dist, "utf8");
    const injection = bundled.match(/__insertCSS\("((?:[^"\\]|\\.)*)"\)/);
    if (!injection)
      throw new Error("sonner no longer injects its styles; drop SONNER_STYLE_HASH from csp.ts");
    const styles = JSON.parse(`"${injection[1]}"`) as string;
    const hash = `'sha256-${createHash("sha256").update(styles, "utf8").digest("base64")}'`;
    expect(hash).toBe(SONNER_STYLE_HASH);
  });
});

describe("the style policy of the web app", () => {
  afterEach(() => resetConfigForTests());

  it("allows the favicon's dark-mode rule only on the SVG", async () => {
    overrideConfigForTests({ WEB_DIST_DIR: path.resolve(import.meta.dirname, "../../../web/public") });
    const app = createApp();
    const icon = await app.request("/favicon.svg");
    expect(icon.status).toBe(200);
    const style = (await icon.text()).match(/<style>([^<]+)<\/style>/)?.[1];
    if (!style) throw new Error("Missing favicon stylesheet");
    const hash = `'sha256-${createHash("sha256").update(style).digest("base64")}'`;
    expect(icon.headers.get("content-security-policy")).toContain(hash);
    const other = await app.request("/");
    expect(other.headers.get("content-security-policy")).not.toContain(hash);
  });

  it("uses a fresh nonce for each page and allows it in the policy", async () => {
    // The web app copies the page's nonce into window.__webpack_nonce__, so it
    // must be the header's; a nonce that outlives one answer could be reused.
    const dist = mkdtempSync(path.join(tmpdir(), "iam-web-"));
    writeFileSync(path.join(dist, "index.html"), "<html><head></head><body></body></html>");
    overrideConfigForTests({ WEB_DIST_DIR: dist });
    const app = createApp();
    const nonces: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const page = await app.request("/", { headers: { accept: "text/html" } });
      const inPage = (await page.text()).match(/<meta name="csp-style-nonce" content="([^"]*)"/)?.[1];
      const inPolicy = page.headers.get("content-security-policy")?.match(/'nonce-([^']+)'/)?.[1];
      expect(inPage).toBeTruthy();
      expect(inPage).toBe(inPolicy);
      nonces.push(inPage!);
    }
    expect(nonces[0]).not.toBe(nonces[1]);
  });
});
