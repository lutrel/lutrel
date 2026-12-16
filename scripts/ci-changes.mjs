// The job groups a push or PR runs, one flag per group; see docs/testing.md (CI gating).
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// The macOS desktop job and the two E2E suites: too slow for every PR, so only a full run has them.
const FULL_ONLY = ["desktop", "web", "extension"];

export const AREAS = ["code", ...FULL_ONLY];

const isDocs = (file) => file.startsWith("docs/") || file.endsWith(".md");
const inPackage = (file) => /^(apps|packages|infra)\/[^/]+\//.test(file);

/**
 * A full run (a release tag or a manual workflow_dispatch) runs every area. Otherwise only the code
 * checks run, for any change outside docs and Markdown, or for a push whose base is unknown.
 */
export function decide({ full, base, baseKnown, files }) {
  if (full) return Object.fromEntries(AREAS.map((area) => [area, true]));
  const code = !base || !baseKnown || files.some((file) => !isDocs(file));
  return { code, ...Object.fromEntries(FULL_ONLY.map((area) => [area, false])) };
}

/**
 * The base for `turbo --affected`, or "" to run every package: turbo ignores files outside the
 * workspace packages (lockfile, turbo.json, workflows), so any such change runs everything.
 */
export function affectedBase({ full, base, baseKnown, files }) {
  if (full || !base || !baseKnown) return "";
  return files.filter((file) => !isDocs(file)).every(inPackage) ? base : "";
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function main() {
  const base = process.env.BASE ?? "";
  let baseKnown = false;
  try {
    git(["cat-file", "-e", `${base}^{commit}`]);
    baseKnown = Boolean(base);
  } catch {
    // Not in the history: the push's first commit or a force push.
  }
  const files = baseKnown
    ? git(["diff", "--name-only", base, "HEAD"]).split("\n").filter(Boolean)
    : [];
  const input = { full: process.env.FULL_RUN === "true", base, baseKnown, files };
  for (const [area, run] of Object.entries(decide(input))) console.log(`${area}=${run}`);
  console.log(`affected_base=${affectedBase(input)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
