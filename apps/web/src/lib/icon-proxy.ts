/**
 * The web host's favicon route (`Caddyfile`, Vite's dev proxy): `/icons/<host>.ico` is fetched from
 * `ICON_UPSTREAM/ip3/<host>.ico` and nothing else. The host is DNS labels only, so no port, path,
 * query or userinfo reaches the upstream URL (no open proxy). Pinned by `website-icons.test.ts`.
 */
export const ICON_HOST_PATTERN = "(?:[a-z0-9-]+\\.)+[a-z0-9-]+";
export const ICON_ROUTE = `^/icons/(${ICON_HOST_PATTERN})\\.ico$`;
export const ICON_UPSTREAM = "https://icons.duckduckgo.com";
