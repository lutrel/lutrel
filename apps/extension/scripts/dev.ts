// Builds the extension for one browser, runs it there (web-ext, own profile in .dev-profile/) and
// rebuilds on every change in src/ or packages/. Usage: node scripts/dev.ts [chrome|firefox] [--no-browser]
// (--no-browser: only builds and watches, for a browser of your own on dist/dev/<browser>).
// Not the package's `dev` script: turbo would run it with the root `pnpm dev` and open a browser.
import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildExtension, defaultBuildOptions } from "./bundle.ts";
import { BROWSERS, type Browser } from "./manifest.ts";
import { coalesce, isSourceChange } from "./watch.ts";

const WEB_EXT_TARGET: Record<Browser, string> = { chrome: "chromium", firefox: "firefox-desktop" };

const args = process.argv.slice(2);
const noBrowser = args.includes("--no-browser");
const browser = (args.find((arg) => !arg.startsWith("--")) ?? "chrome") as Browser;
if (!BROWSERS.includes(browser)) {
  console.error(`Unknown browser "${browser}", expected one of: ${BROWSERS.join(", ")}`);
  process.exit(1);
}

const root = path.resolve(import.meta.dirname, "..");
const distDir = path.join(root, "dist", "dev");
// A build empties the extension's directory first: web-ext watches this stamp, written after a
// build that succeeded, so it never reloads a half-written extension.
const reloadStamp = path.join(distDir, `reload-${browser}`);
const options = await defaultBuildOptions();

async function rebuild(): Promise<boolean> {
  const started = performance.now();
  try {
    await buildExtension(browser, distDir, options);
  } catch (error) {
    console.error(`${browser}: build failed\n`, error);
    return false;
  }
  await writeFile(reloadStamp, String(Date.now()));
  console.log(`${browser}: built in ${Math.round(performance.now() - started)} ms`);
  return true;
}

if (!(await rebuild())) process.exit(1);

const trigger = coalesce(async () => {
  await rebuild();
}, 100);
for (const dir of [path.join(root, "src"), path.resolve(root, "../../packages")]) {
  watch(dir, { recursive: true }, (_event, file) => {
    if (isSourceChange(file)) trigger();
  });
}

if (noBrowser) {
  console.log(`${browser}: watching, load ${path.join(distDir, browser)} yourself`);
} else {
  await runWebExt();
}

async function runWebExt() {
  const profile = path.join(root, ".dev-profile", browser);
  // web-ext creates a missing profile with a non-recursive mkdir, so the parent must exist.
  await mkdir(path.dirname(profile), { recursive: true });
  const webExt = spawn(
    "web-ext",
    [
      "run",
      `--source-dir=${path.join(distDir, browser)}`,
      `--target=${WEB_EXT_TARGET[browser]}`,
      `--watch-file=${reloadStamp}`,
      browser === "chrome" ? `--chromium-profile=${profile}` : `--firefox-profile=${profile}`,
      "--profile-create-if-missing",
      "--keep-profile-changes",
    ],
    { stdio: "inherit" },
  );
  webExt.on("exit", (code) => process.exit(code ?? 0));
}
