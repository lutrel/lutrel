// The checks CI runs only for a release or a manual run (docs/testing.md, CI gating), run locally in turn.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tauri = "apps/desktop/src-tauri";

export const CHECKS = [
  { name: "desktop build", command: ["pnpm", "--filter", "desktop", "build"] },
  { name: "cargo fmt", command: ["cargo", "fmt", "--check"], cwd: tauri },
  // After the desktop build: the Rust tests need apps/web/dist (apps/desktop/CLAUDE.md).
  { name: "cargo test", command: ["cargo", "test"], cwd: tauri },
  { name: "web e2e", command: ["pnpm", "--filter", "web", "e2e"] },
  { name: "extension e2e", command: ["pnpm", "--filter", "extension", "e2e"] },
];

/** One check per root `stryker:*` script, so a new target needs no change here. */
export function mutationChecks(scripts) {
  return Object.keys(scripts)
    .filter((name) => name.startsWith("stryker:"))
    .map((name) => ({ name, command: ["pnpm", name] }));
}

export function parseArgs(argv) {
  const options = { mutation: false, dryRun: false };
  for (const arg of argv) {
    if (arg === "--mutation") options.mutation = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else throw new Error(`unknown option ${arg} (use --mutation, --dry-run)`);
  }
  return options;
}

/** Runs every check, also after a failure; `ok` is null for a check not run (--dry-run). */
export function runChecks(checks, run) {
  return checks.map((check) => ({ name: check.name, ok: run(check) }));
}

export function summary(results) {
  const label = (ok) => (ok === null ? "skip" : ok ? "pass" : "FAIL");
  return results.map(({ name, ok }) => `${label(ok)}  ${name}`).join("\n");
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
    return;
  }
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const checks = [...CHECKS, ...(options.mutation ? mutationChecks(scripts) : [])];
  const results = runChecks(checks, (check) => {
    const where = check.cwd ? ` (in ${check.cwd})` : "";
    console.log(`\n==> ${check.name}: ${check.command.join(" ")}${where}`);
    if (options.dryRun) return null;
    const [command, ...args] = check.command;
    const { status } = spawnSync(command, args, {
      cwd: join(root, check.cwd ?? ""),
      stdio: "inherit",
    });
    return status === 0;
  });
  console.log(`\n${summary(results)}`);
  if (results.some(({ ok }) => ok === false)) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
