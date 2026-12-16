const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The origin of the server the web build syncs with (`VITE_SERVER_URL`); undefined when unset, a build for local
 * vaults only. HTTPS, or plain HTTP to a server on this machine (development).
 */
export function serverOrigin(serverUrl) {
  if (!serverUrl?.trim()) return undefined;
  const url = URL.canParse(serverUrl) ? new URL(serverUrl) : undefined;
  if (
    !url ||
    url.username ||
    url.password ||
    !(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)))
  )
    throw new Error(
      `VITE_SERVER_URL: "${serverUrl}" is not an https URL (e.g. https://pass.example.com/trpc)`,
    );
  return url.origin;
}

/** The shell's CSP with the server's origin as the one extra `connect-src` source (tRPC calls and SSE). */
export function cspWithServer(csp, origin) {
  if (!origin) return csp;
  return csp.replace(/connect-src ([^;]*);/, `connect-src $1 ${origin};`);
}

/** The `--config` merge that lets the window reach that server, or undefined for a local-only build. */
export function serverConfig(csp, serverUrl) {
  const origin = serverOrigin(serverUrl);
  return origin && { app: { security: { csp: cspWithServer(csp, origin) } } };
}
