import { existsSync } from "node:fs";
import path from "node:path";
import { PRODUCT_NAME, TAGLINE } from "@repo/ui-shared/copy";
import { describe, expect, it } from "vitest";
import { RELEASE_ORIGINS } from "../src/shared/web-verify.ts";
import { BROWSERS, createManifest, ENTRY } from "./manifest.ts";

const SERVER = "https://pass.example.com/trpc";

describe("createManifest", () => {
  it("runs the Chrome background as a module service worker with the offscreen permission", () => {
    const manifest = createManifest("chrome", "1.2.3", SERVER);
    expect(manifest).toMatchObject({
      manifest_version: 3,
      version: "1.2.3",
      minimum_chrome_version: "130",
      background: { service_worker: ENTRY.background, type: "module" },
      permissions: [
        "offscreen",
        "storage",
        "alarms",
        "activeTab",
        "clipboardWrite",
        "nativeMessaging",
      ],
    });
    expect(manifest).not.toHaveProperty("browser_specific_settings");
  });

  it("runs the Firefox background as an event page script with a gecko id and no offscreen", () => {
    const manifest = createManifest("firefox", "1.2.3", SERVER);
    expect(manifest).toMatchObject({
      manifest_version: 3,
      version: "1.2.3",
      background: { scripts: [ENTRY.background], type: "module" },
      permissions: ["storage", "alarms", "activeTab", "clipboardWrite", "nativeMessaging"],
      browser_specific_settings: { gecko: { id: expect.any(String) } },
    });
    expect(manifest.background).not.toHaveProperty("service_worker");
  });

  it("names and describes the extension with the shared product copy", () => {
    for (const browser of BROWSERS) {
      const { name, description } = createManifest(browser, "1.2.3", SERVER);
      expect(name).toBe(PRODUCT_NAME);
      expect(description).toBe(TAGLINE);
    }
  });

  it("ships a file for every icon it declares", () => {
    const { icons } = createManifest("chrome", "1.0.0", SERVER);
    for (const file of Object.values(icons as Record<string, string>)) {
      expect(existsSync(path.join(import.meta.dirname, "..", file))).toBe(true);
    }
  });

  it("declares the same popup and content scripts for both browsers", () => {
    for (const browser of ["chrome", "firefox"] as const) {
      expect(createManifest(browser, "1.0.0", SERVER)).toMatchObject({
        action: { default_popup: ENTRY.popup },
        content_scripts: [{ js: [ENTRY.content] }, { js: [ENTRY.webauthn] }],
      });
    }
  });

  it("runs the WebAuthn wrapper in the page's own world, in every frame, before the page's scripts", () => {
    for (const browser of ["chrome", "firefox"] as const) {
      const scripts = createManifest(browser, "1.0.0", SERVER).content_scripts as unknown[];
      expect(scripts[1]).toEqual({
        matches: ["https://*/*", "http://*/*"],
        js: [ENTRY.webauthn],
        run_at: "document_start",
        all_frames: true,
        world: "MAIN",
      });
      expect(scripts[0]).not.toHaveProperty("world");
    }
  });

  it("runs the content script in every frame and lets web pages frame the menu and the prompts alone", () => {
    for (const browser of ["chrome", "firefox"] as const) {
      expect(createManifest(browser, "1.0.0", SERVER)).toMatchObject({
        content_scripts: [
          { matches: ["https://*/*", "http://*/*"], all_frames: true },
          { matches: ["https://*/*", "http://*/*"], all_frames: true },
        ],
        web_accessible_resources: [
          {
            resources: [ENTRY.menu, ENTRY.save, ENTRY.passkey],
            matches: ["https://*/*", "http://*/*"],
          },
        ],
      });
    }
  });

  it("serves Chrome's framed pages only under the session-random dynamic URL, Firefox's under its own random origin", () => {
    expect(createManifest("chrome", "1.0.0", SERVER).web_accessible_resources).toEqual([
      {
        resources: [ENTRY.menu, ENTRY.save, ENTRY.passkey],
        matches: ["https://*/*", "http://*/*"],
        use_dynamic_url: true,
      },
    ]);
    expect(createManifest("firefox", "1.0.0", SERVER).web_accessible_resources).toEqual([
      {
        resources: [ENTRY.menu, ENTRY.save, ENTRY.passkey],
        matches: ["https://*/*", "http://*/*"],
      },
    ]);
  });

  it("may fetch from the server's origin only, and lets extension pages compile WebAssembly", () => {
    for (const browser of ["chrome", "firefox"] as const) {
      const manifest = createManifest(browser, "1.0.0", SERVER);
      expect(manifest.host_permissions).toEqual(["https://pass.example.com/*"]);
      expect(manifest.content_security_policy).toEqual({
        extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
      });
    }
  });

  it("also holds the web app's origin, the biometric unlock's rpId, when it is another", () => {
    for (const browser of ["chrome", "firefox"] as const) {
      expect(
        createManifest(browser, "1.0.0", SERVER, "https://vault.example.com/app").host_permissions,
      ).toContain("https://vault.example.com/*");
      expect(
        createManifest(browser, "1.0.0", SERVER, "https://pass.example.com/").host_permissions,
      ).toEqual(["https://pass.example.com/*", ...RELEASE_ORIGINS.map((o) => `${o}/*`)]);
    }
  });

  it("fetches the GitHub releases only when it checks a web app", () => {
    for (const browser of ["chrome", "firefox"] as const) {
      const withWeb = createManifest(browser, "1.0.0", SERVER, "https://vault.example.com");
      expect(withWeb.host_permissions).toEqual(
        expect.arrayContaining(RELEASE_ORIGINS.map((origin) => `${origin}/*`)),
      );
      expect(createManifest(browser, "1.0.0", SERVER).host_permissions).toEqual([
        "https://pass.example.com/*",
      ]);
    }
  });

  it("refuses a web app URL that isn't https: WebAuthn takes no localhost rpId there", () => {
    expect(() => createManifest("chrome", "1.0.0", SERVER, "http://localhost:5173")).toThrow(
      /https/,
    );
  });

  it("refuses a server URL that isn't absolute", () => {
    expect(() => createManifest("chrome", "1.0.0", "/trpc")).toThrow();
  });
});
