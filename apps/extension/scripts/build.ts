// Builds and packs the extension for every browser. Usage: node scripts/build.ts
// EXTENSION_SERVER_URL: the server's tRPC URL (default: the local dev server).
// EXTENSION_WEB_URL: the web app's https URL, the biometric unlock's rpId (default: none, no biometric unlock).
import path from "node:path";
import { buildExtension, defaultBuildOptions } from "./bundle.ts";
import { BROWSERS } from "./manifest.ts";

const root = path.resolve(import.meta.dirname, "..");
const options = await defaultBuildOptions();

for (const browser of BROWSERS) {
  const { zipPath } = await buildExtension(browser, path.join(root, "dist"), options);
  console.log(`${browser}: ${path.relative(root, zipPath)}`);
}
