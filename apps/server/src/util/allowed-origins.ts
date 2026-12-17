import { serverEnv } from "../env";

/** The desktop app's bundled web build (Tauri on macOS); it has no rpId domain, so CORS only. */
export const DESKTOP_ORIGIN = "tauri://localhost";

/** The Vite dev server, `vite preview`, the e2e web container, `cargo tauri dev` and the desktop app. */
const DEV_ORIGINS = [
  "http://localhost:5173",
  "http://localhost:4173",
  "http://localhost:8080",
  "http://127.0.0.1:1430",
  DESKTOP_ORIGIN,
];

/**
 * Exact origins (scheme, host, port) the web app is served from: CORS and the
 * WebAuthn origin check. `CORS_ORIGIN` is a comma-separated list; without it
 * only development gets the local defaults.
 */
export function parseAllowedOrigins(value: string | undefined, production: boolean): Set<string> {
  const entries = value
    ?.split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!entries?.length) {
    if (production) throw new Error("CORS_ORIGIN must be set in production");
    return new Set(DEV_ORIGINS);
  }
  return new Set(entries.map(toOrigin));
}

function isHttpHost(url: URL): boolean {
  return (url.protocol === "https:" || url.protocol === "http:") && !url.host.includes("*");
}

/** No credentials, path, query or fragment: nothing an origin doesn't hold. */
function isBareOrigin(url: URL): boolean {
  return !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash;
}

function toOrigin(entry: string): string {
  if (entry.toLowerCase().replace(/\/$/, "") === DESKTOP_ORIGIN) return DESKTOP_ORIGIN;
  const url = URL.canParse(entry) ? new URL(entry) : undefined;
  if (!url || !isHttpHost(url) || !isBareOrigin(url))
    throw new Error(`CORS_ORIGIN: "${entry}" is not an origin (e.g. https://pass.example.com)`);
  return url.origin;
}

/**
 * The origins a WebAuthn assertion (device login) may come from, each with the rpId its
 * authenticator data must name: a web origin its own host, an extension origin (`EXTENSION_ORIGINS`,
 * comma-separated) the web app's host the extension prompts for (`EXTENSION_RP_ID`, by default the
 * first web origin's host). See docs/architecture/auth.md (device login).
 */
export function parseWebAuthnOrigins(
  webOrigins: ReadonlySet<string>,
  extensionOrigins: string | undefined,
  extensionRpId: string | undefined,
): Map<string, string> {
  const origins = new Map(
    [...webOrigins]
      .filter((origin) => origin !== DESKTOP_ORIGIN)
      .map((origin) => [origin, new URL(origin).hostname]),
  );
  const entries = extensionOrigins
    ?.split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!entries?.length) return origins;

  const webHosts = new Set(origins.values());
  const rpId = extensionRpId?.trim().toLowerCase() || webHosts.values().next().value;
  if (!rpId || !webHosts.has(rpId))
    throw new Error(`EXTENSION_RP_ID: "${rpId ?? ""}" is not the host of a CORS_ORIGIN`);
  for (const entry of entries) origins.set(toExtensionOrigin(entry), rpId);
  return origins;
}

// Chrome: chrome-extension://<extension id>; Firefox: moz-extension://<sha256 of the gecko id, a–p>.
const EXTENSION_ORIGIN = /^(chrome|moz)-extension:\/\/[a-z0-9-]+\/?$/i;

function toExtensionOrigin(entry: string): string {
  if (!EXTENSION_ORIGIN.test(entry))
    throw new Error(
      `EXTENSION_ORIGINS: "${entry}" is not an extension origin (e.g. chrome-extension://<id>)`,
    );
  return entry.toLowerCase().replace(/\/$/, "");
}

export const allowedOrigins = parseAllowedOrigins(serverEnv.CORS_ORIGIN, serverEnv.production);

export const webAuthnOrigins = parseWebAuthnOrigins(
  allowedOrigins,
  serverEnv.EXTENSION_ORIGINS,
  serverEnv.EXTENSION_RP_ID,
);
