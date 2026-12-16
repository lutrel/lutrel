// The areas a push or PR touches, one flag per CI job group; see docs/testing.md (CI gating).
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const install =
  "package\\.json$|pnpm-(lock|workspace)\\.yaml$|turbo\\.json$|\\.node-version$|\\.bun-version$|\\.npmrc$|patches/";
const decider = "\\.github/workflows/changes\\.yml$|scripts/ci-changes\\.mjs$";
// The web E2E stack builds both images from these (docker-compose.test.yml); the extension E2E boots it too.
const e2eStack =
  "apps/(web|server|landing)/|Dockerfile\\.(web|server)$|docker-compose\\.test\\.yml$|Caddyfile$|\\.dockerignore$|\\.github/workflows/e2e\\.yml$|\\.github/actions/";

const patterns = {
  code: /./,
  desktop: `apps/(desktop|web)/|\\.github/workflows/ci\\.yml$`,
  web: e2eStack,
  extension: `apps/extension/|${e2eStack}`,
};

export const AREAS = Object.keys(patterns);

const matchers = Object.fromEntries(
  Object.entries(patterns).map(([area, pattern]) => [
    area,
    area === "code" ? pattern : new RegExp(`^(${pattern}|packages/|${install}|${decider})`),
  ]),
);

const isDocs = (file) => file.startsWith("docs/") || file.endsWith(".md");
const inPackage = (file) => /^(apps|packages|infra)\/[^/]+\//.test(file);

/** One flag per area: does any changed file outside docs and Markdown fall in it. */
export function areas(files) {
  const code = files.filter((file) => !isDocs(file));
  return Object.fromEntries(
    AREAS.map((area) => [area, code.some((file) => matchers[area].test(file))]),
  );
}

/** A release, or a push whose base is unknown (new branch, force push), runs every area. */
export function decide({ release, base, baseKnown, files }) {
  if (release || !base || !baseKnown) return Object.fromEntries(AREAS.map((area) => [area, true]));
  return areas(files);
}

/**
 * The base for `turbo --affected`, or "" to run every package: turbo ignores files outside the
 * workspace packages (lockfile, turbo.json, workflows), so any such change runs everything.
 */
export function affectedBase({ release, base, baseKnown, files }) {
  if (release || !base || !baseKnown) return "";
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
  const input = { release: process.env.RELEASE === "true", base, baseKnown, files };
  for (const [area, run] of Object.entries(decide(input))) console.log(`${area}=${run}`);
  console.log(`affected_base=${affectedBase(input)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
