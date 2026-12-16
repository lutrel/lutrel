import { describe, expect, it } from "vitest";
import { DESKTOP_ORIGIN, parseAllowedOrigins, parseWebAuthnOrigins } from "./allowed-origins";

describe("parseAllowedOrigins", () => {
  it("keeps exact origins from a comma-separated list", () => {
    expect(parseAllowedOrigins(" https://pass.example.com, http://localhost:3001/ ", true)).toEqual(
      new Set(["https://pass.example.com", "http://localhost:3001"]),
    );
  });

  it("normalises an origin the way browsers send it", () => {
    expect(parseAllowedOrigins("HTTPS://Pass.Example.com:443,https://bücher.de", true)).toEqual(
      new Set(["https://pass.example.com", "https://xn--bcher-kva.de"]),
    );
  });

  it("allows no localhost origin once one is configured", () => {
    expect(parseAllowedOrigins("https://pass.example.com", false)).toEqual(
      new Set(["https://pass.example.com"]),
    );
  });

  it("falls back to the local dev origins outside production", () => {
    expect(parseAllowedOrigins(undefined, false)).toContain("http://localhost:5173");
    expect(parseAllowedOrigins(" ", false)).toContain("http://localhost:8080");
    expect(parseAllowedOrigins(undefined, false)).toContain("http://127.0.0.1:1430");
    expect(parseAllowedOrigins(undefined, false)).toContain(DESKTOP_ORIGIN);
  });

  it("allows the desktop app's origin", () => {
    expect(parseAllowedOrigins("https://pass.example.com, TAURI://localhost/", true)).toEqual(
      new Set(["https://pass.example.com", "tauri://localhost"]),
    );
  });

  it("refuses to start in production without one", () => {
    expect(() => parseAllowedOrigins(undefined, true)).toThrow(/CORS_ORIGIN/);
  });

  it.each([
    "pass.example.com",
    "https://pass.example.com/app",
    "https://user@pass.example.com",
    "https://pass.example.com/?x",
    "null",
    "file:///tmp",
    "https://*.example.com",
    "tauri://evil.example",
    "tauri://localhost/app",
  ])("refuses %s", (entry) => {
    expect(() => parseAllowedOrigins(entry, true)).toThrow(/not an origin/);
  });
});

describe("parseWebAuthnOrigins", () => {
  const web = new Set(["https://pass.example.com", "https://alt.example.org"]);
  const chrome = `chrome-extension://${"a".repeat(32)}`;
  const firefox = `moz-extension://${"b".repeat(64)}`;

  it("gives each web origin its own host as rpId", () => {
    expect(parseWebAuthnOrigins(web, undefined, undefined)).toEqual(
      new Map([
        ["https://pass.example.com", "pass.example.com"],
        ["https://alt.example.org", "alt.example.org"],
      ]),
    );
  });

  it("leaves out the desktop app's origin: it has no rpId domain", () => {
    const withDesktop = new Set([DESKTOP_ORIGIN, ...web]);
    expect(parseWebAuthnOrigins(withDesktop, undefined, undefined).has(DESKTOP_ORIGIN)).toBe(false);
    expect(parseWebAuthnOrigins(withDesktop, chrome, undefined).get(chrome)).toBe(
      "pass.example.com",
    );
    expect(() => parseWebAuthnOrigins(withDesktop, chrome, "localhost")).toThrow(/EXTENSION_RP_ID/);
  });

  it("gives the extension origins the configured rpId, by default the first web origin's host", () => {
    const origins = parseWebAuthnOrigins(web, ` ${chrome}, ${firefox}/ `, undefined);
    expect(origins.get(chrome)).toBe("pass.example.com");
    expect(origins.get(firefox)).toBe("pass.example.com");

    const alt = parseWebAuthnOrigins(web, chrome, " Alt.Example.org ");
    expect(alt.get(chrome)).toBe("alt.example.org");
    expect(alt.get("https://pass.example.com")).toBe("pass.example.com");
  });

  it("normalises an extension origin the way browsers send it", () => {
    const upper = `CHROME-EXTENSION://${"A".repeat(32)}`;
    expect(parseWebAuthnOrigins(web, upper, undefined).has(chrome)).toBe(true);
  });

  it("refuses an rpId that isn't the host of a web origin", () => {
    expect(() => parseWebAuthnOrigins(web, chrome, "evil.example")).toThrow(/EXTENSION_RP_ID/);
    expect(() => parseWebAuthnOrigins(web, chrome, "example.com")).toThrow(/EXTENSION_RP_ID/);
  });

  it.each([
    "https://pass.example.com",
    `chrome-extension://${"a".repeat(32)}/popup.html`,
    "safari-web-extension://abc",
    "chrome-extension://",
    "moz-extension://a.b",
  ])("refuses %s as an extension origin", (entry) => {
    expect(() => parseWebAuthnOrigins(web, entry, undefined)).toThrow(/EXTENSION_ORIGINS/);
  });
});
