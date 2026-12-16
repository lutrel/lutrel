import path from "node:path";

export const WEB_URL = `http://localhost:${process.env.WEB_PORT ?? "8080"}`;
/** The web container proxies /trpc to the server, as in production. */
export const SERVER_URL = `${WEB_URL}/trpc`;
/** The unpacked test build; dist/ is git-ignored and dist/chrome stays the user's own build. */
export const E2E_DIST = path.resolve(import.meta.dirname, "../../dist/e2e");
export const EXTENSION_DIR = path.join(E2E_DIST, "chrome");

/** The fixture pages' server (`site.ts`), reached under two origins so a frame can be cross-origin. */
export const SITE_PORT = Number(process.env.EXTENSION_SITE_PORT ?? "4319");
export const SITE = {
  origin: `http://localhost:${SITE_PORT}`,
  crossOrigin: `http://127.0.0.1:${SITE_PORT}`,
};
