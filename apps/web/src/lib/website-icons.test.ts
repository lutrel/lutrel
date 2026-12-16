import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ICON_ROUTE, ICON_UPSTREAM } from "./icon-proxy";
import { websiteIconUrl } from "./website-icons";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const caddyfile = read("../../../../Caddyfile");
const iconHandle = /^\thandle @icon \{\n[\s\S]*?^\t\}$/m.exec(caddyfile)?.[0] ?? "";

describe("the website icon route", () => {
  it("is the Caddyfile's", () => {
    expect(caddyfile).toContain(`path_regexp icon ${ICON_ROUTE}\n`);
    expect(iconHandle).toContain(`reverse_proxy ${ICON_UPSTREAM} {`);
    // The trailing ? drops the client's query: only the matched host reaches the upstream.
    expect(iconHandle).toContain("rewrite * /ip3/{re.icon.1}.ico?\n");
  });

  it("forwards nothing that names the user", () => {
    for (const header of ["Cookie", "Authorization", "Referer", "X-Forwarded-For"])
      expect(iconHandle).toContain(`header_up -${header}\n`);
    expect(iconHandle).toContain("header_down -Set-Cookie\n");
  });

  it("caches only a found icon", () => {
    expect(iconHandle).toContain("header_down Cache-Control no-store\n");
    expect(iconHandle).toMatch(
      /header Cache-Control "public, max-age=86400" \{\n\t+match status 2xx\n/,
    );
  });

  it.each(["github.com", "mail.google.com", "xn--bcher-kva.example", "my-site.co.uk"])(
    "forwards %s",
    (host) => {
      expect(new RegExp(ICON_ROUTE).exec(`/icons/${host}.ico`)?.[1]).toBe(host);
    },
  );

  it.each([
    "localhost",
    "evil.com/x",
    "evil.com%2Fx",
    "a..b",
    ".evil.com",
    "127.0.0.1:80",
    "user@evil.com",
    "Evil.com",
    "evil.com?x=",
    "evil.com#x",
  ])("refuses %s (no open proxy)", (host) => {
    expect(new RegExp(ICON_ROUTE).test(`/icons/${host}.ico`)).toBe(false);
  });
});

describe("COEP", () => {
  // WebKit has no credentialless: only require-corp makes Safari cross-origin isolated (OPFS).
  it("is require-corp in the Caddyfile and the dev server", () => {
    expect(caddyfile).toMatch(/^\s*Cross-Origin-Embedder-Policy require-corp$/m);
    expect(read("../../vite.config.ts")).toContain(
      'res.setHeader("Cross-Origin-Embedder-Policy", "require-corp")',
    );
  });

  it("lets no cross-origin image into the CSP: require-corp would block it", () => {
    const imgSrc = /img-src ([^;]*);/.exec(caddyfile)?.[1];
    expect(imgSrc).toBe("'self' data: blob:");
  });
});

describe("websiteIconUrl", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("goes through our origin", () => {
    expect(websiteIconUrl("github.com")).toBe("/icons/github.com.ico");
  });

  it("asks for nothing the route would refuse", () => {
    expect(websiteIconUrl("localhost")).toBeNull();
  });

  it("goes straight to DuckDuckGo in the desktop shell, which has no icon route", () => {
    vi.stubGlobal("isTauri", true);

    expect(websiteIconUrl("github.com")).toBe("https://icons.duckduckgo.com/ip3/github.com.ico");
  });
});
