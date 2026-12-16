import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PATTERN = /passmgr/i;

// Files that may name the old product. Keep it short: every entry needs a reason.
export const ALLOWLIST = [
  { file: "README.md", reason: 'the "Formerly passmgr" note' },
  { file: "CHANGELOG.md", reason: "release history describes the rename" },
  {
    file: ".env.production.example",
    reason: "LEGACY_HOSTNAMES example: the old hostname still has to redirect",
  },
  {
    file: "packages/crypto/test/protocol-strings.test.ts",
    reason: "asserts the old passmgr/ protocol prefix is gone",
  },
  { file: "scripts/check-old-name.mjs", reason: "defines the pattern" },
  { file: "scripts/check-old-name.test.mjs", reason: "tests the pattern" },
];

/** Hits as `path:line` in files outside the allowlist. */
export function check(files, read, allowlist = ALLOWLIST) {
  const allowed = new Set(allowlist.map((entry) => entry.file));
  return files
    .filter((file) => !allowed.has(file))
    .flatMap((file) =>
      read(file)
        .split("\n")
        .flatMap((line, index) => (PATTERN.test(line) ? [`${file}:${index + 1}`] : [])),
    );
}

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: root,
      encoding: "utf8",
    },
  )
    .split("\0")
    .filter(Boolean);
  const hits = check(files, (file) => {
    try {
      const text = readFileSync(join(root, file), "utf8");
      return text.includes("\0") ? "" : text;
    } catch (error) {
      // A tracked file deleted in the working tree is not a hit.
      if (error.code === "ENOENT") return "";
      throw error;
    }
  });
  if (hits.length === 0) return;
  console.error(
    `"passmgr" is the old name (allowlist: scripts/check-old-name.mjs):\n${hits.join("\n")}`,
  );
  process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
