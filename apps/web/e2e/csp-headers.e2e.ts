import { expect, test } from "@playwright/test";

test.describe("security headers", () => {
  test("COEP=require-corp and COOP=same-origin are set on the SPA", async ({ request }) => {
    const res = await request.get("/", { failOnStatusCode: false, maxRedirects: 0 });
    expect(res.status()).toBe(200);
    expect(res.headers()["cross-origin-embedder-policy"]).toBe("require-corp");
    expect(res.headers()["cross-origin-opener-policy"]).toBe("same-origin");
  });

  test("Content-Security-Policy locks the SPA to its own origin", async ({ request }) => {
    const res = await request.get("/");
    const csp = res.headers()["content-security-policy"];
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    // Without it Argon2 silently falls back to pure JS (several times slower).
    expect(csp).toMatch(/script-src[^;]*'wasm-unsafe-eval'/);
    // The breach check's only third-party call (HIBP range API).
    expect(csp).toMatch(/connect-src[^;]* https:\/\/api\.pwnedpasswords\.com[ ;]/);
    // require-corp blocks cross-origin images without CORP: website icons come through /icons/.
    expect(csp).toMatch(/img-src 'self' data: blob:;/);
  });

  // The SPA must actually boot under the CSP (sqlite-wasm and Argon2 need
  // 'wasm-unsafe-eval', sqlite-wasm blob: workers).
  test("the app runs without CSP violations", async ({ page }) => {
    const violations: string[] = [];
    page.on("console", (msg) => {
      if (/Content Security Policy/i.test(msg.text())) violations.push(msg.text());
    });
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    expect(violations).toEqual([]);
  });

  test("the icon route forwards only a host name", async ({ request }) => {
    for (const path of ["/icons/localhost.ico", "/icons/evil.com%2Fx.ico", "/icons/a..b.ico"]) {
      const res = await request.get(path);
      // Not proxied: the SPA fallback answers.
      expect(res.headers()["content-type"], path).toContain("text/html");
      expect(res.headers()["cross-origin-resource-policy"], path).toBeUndefined();
    }
  });

  test("hardening headers are set", async ({ request }) => {
    const headers = (await request.get("/")).headers();
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["referrer-policy"]).toBe("no-referrer");
  });
});
