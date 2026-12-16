import webStackSetup from "../../web/e2e/global-setup.ts";
import { buildExtension, defaultBuildOptions } from "../scripts/bundle.ts";
import { E2E_DIST, SERVER_URL } from "./helpers/paths.ts";
import { startSite } from "./helpers/site.ts";

/**
 * Builds the Chrome extension against the test stack's server, starts the web E2E stack and the
 * fixture pages. Resolves the fixture server's stop; the stack stops in global-teardown.ts.
 */
export default async function globalSetup() {
  const { version } = await defaultBuildOptions();
  await buildExtension("chrome", E2E_DIST, { version, serverUrl: SERVER_URL });
  await webStackSetup();
  return startSite();
}
