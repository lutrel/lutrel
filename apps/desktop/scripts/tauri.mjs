// `cargo tauri <command> [args]`, with the server of VITE_SERVER_URL added to the CSP (the CSP is compiled in)
// and, given a provisioning profile, the entitlements Touch ID needs (in dev through scripts/dev-bundle-run.sh).
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serverConfig } from "./server-origin.mjs";
import { devRunnerEnv, touchIdEntitlements, touchIdSigningConfig } from "./touch-id-signing.mjs";

const [command, ...args] = process.argv.slice(2);
const conf = JSON.parse(
  readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
);
const merge = serverConfig(conf.app.security.csp, process.env.VITE_SERVER_URL);
const targetDir = new URL("../src-tauri/target/", import.meta.url);
const entitlementsPath = fileURLToPath(new URL("lutrel.entitlements", targetDir));
const signing = touchIdSigningConfig(
  { teamId: process.env.APPLE_TEAM_ID, profile: process.env.LUTREL_PROVISIONING_PROFILE },
  entitlementsPath,
);
if (signing) {
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(entitlementsPath, touchIdEntitlements(process.env.APPLE_TEAM_ID, conf.identifier));
}
const env =
  signing && command === "dev"
    ? {
        ...process.env,
        ...devRunnerEnv(
          {
            identity: process.env.APPLE_SIGNING_IDENTITY,
            profile: process.env.LUTREL_PROVISIONING_PROFILE,
            entitlementsPath,
            bundleId: conf.identifier,
          },
          fileURLToPath(new URL("dev-bundle-run.sh", import.meta.url)),
        ),
      }
    : process.env;
const configs = [merge, signing]
  .filter(Boolean)
  .flatMap((config) => ["--config", JSON.stringify(config)]);
const result = spawnSync("cargo", ["tauri", command, ...configs, ...args], {
  stdio: "inherit",
  env,
  cwd: new URL("..", import.meta.url),
});
process.exit(result.status ?? 1);
