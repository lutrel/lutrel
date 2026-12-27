import { PRODUCT_NAME, TAGLINE } from "@repo/ui-shared/copy";
import { ENTRY } from "../src/shared/entry.ts";
import { RELEASE_ORIGINS } from "../src/shared/web-verify.ts";

export { ENTRY };

export const BROWSERS = ["chrome", "firefox"] as const;
export type Browser = (typeof BROWSERS)[number];

/** Browsers that run the background as a DOM-less service worker and need an offscreen document. */
export function needsOffscreen(browser: Browser): boolean {
  return browser === "chrome";
}

const ICON_SIZES = [16, 32, 48, 128];
const ICONS = Object.fromEntries(ICON_SIZES.map((size) => [size, `icons/${size}.png`]));

// activeTab: the popup reads the current tab's URL; clipboardWrite: the vault host clears a copied
// password without focus; nativeMessaging: the desktop app's unlock (runtime.connectNative).
const PERMISSIONS = ["storage", "alarms", "activeTab", "clipboardWrite", "nativeMessaging"];

const WEB_PAGES = ["https://*/*", "http://*/*"];

// SQLite (SQLocal) and Argon2 (hash-wasm) compile WebAssembly; MV3 allows nothing looser.
const EXTENSION_PAGES_CSP = "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'";

/**
 * The web app's origin, whose host is the biometric unlock's WebAuthn rpId: https only, as WebAuthn
 * refuses `localhost` from an extension. Undefined without one (no biometric unlock).
 */
export function webOrigin(webUrl: string | undefined): string | undefined {
  if (!webUrl) return undefined;
  const url = new URL(webUrl);
  if (url.protocol !== "https:") throw new Error(`The web app's URL must be https: ${webUrl}`);
  return url.origin;
}

/**
 * The manifest.json for one browser; see apps/extension/CLAUDE.md for the MV3 differences.
 * `serverUrl`: the server's tRPC URL, whose origin the extension may fetch from. `webUrl`: the web
 * app's, whose host the biometric unlock prompts for (the browsers want it as a host permission);
 * with one, the extension also checks the served code against the GitHub releases (RELEASE_ORIGINS).
 */
export function createManifest(
  browser: Browser,
  version: string,
  serverUrl: string,
  webUrl?: string,
): Record<string, unknown> {
  const web = webOrigin(webUrl);
  const origins = new Set([new URL(serverUrl).origin, web, ...(web ? RELEASE_ORIGINS : [])]);
  const common = {
    manifest_version: 3,
    name: PRODUCT_NAME,
    version,
    description: TAGLINE,
    icons: ICONS,
    action: { default_popup: ENTRY.popup, default_icon: ICONS },
    content_scripts: [
      {
        matches: WEB_PAGES,
        js: [ENTRY.content],
        run_at: "document_idle",
        // Sign-in forms in iframes get the inline menu too; each frame matches its own origin.
        all_frames: true,
      },
      {
        matches: WEB_PAGES,
        js: [ENTRY.webauthn],
        // The page's own world, before its scripts: it wraps navigator.credentials.create.
        run_at: "document_start",
        all_frames: true,
        world: "MAIN",
      },
    ],
    host_permissions: [...origins].flatMap((origin) => (origin ? [`${origin}/*`] : [])),
    content_security_policy: { extension_pages: EXTENSION_PAGES_CSP },
  };

  // The inline menu and the save and passkey prompts are framed into web pages; nothing else is reachable.
  const framed = { resources: [ENTRY.menu, ENTRY.save, ENTRY.passkey], matches: WEB_PAGES };

  if (browser === "chrome") {
    return {
      ...common,
      // Chrome's extension id is fixed: pages get the framed pages only under a session-random id, so
      // they can't probe for the extension (see docs/security/threat-model-inputs.md).
      web_accessible_resources: [{ ...framed, use_dynamic_url: true }],
      // 130: the dynamic URL loads in iframes. Alarms fire after 30 s (the clipboard clear) since 120.
      minimum_chrome_version: "130",
      background: { service_worker: ENTRY.background, type: "module" },
      permissions: ["offscreen", ...PERMISSIONS],
    };
  }
  return {
    ...common,
    // Firefox's extension origin is already random per install.
    web_accessible_resources: [framed],
    background: { scripts: [ENTRY.background], type: "module" },
    permissions: PERMISSIONS,
    browser_specific_settings: {
      gecko: { id: "lutrel@lutrel.com", strict_min_version: "128.0" },
    },
  };
}
