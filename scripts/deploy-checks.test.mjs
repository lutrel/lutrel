import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CHECKS, mutationChecks, parseArgs, runChecks, summary } from "./deploy-checks.mjs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("the deploy checks are the desktop job's steps and both E2E suites", () => {
  assert.deepEqual(
    CHECKS.map((check) => check.command.join(" ")),
    [
      "pnpm --filter desktop build",
      "cargo fmt --check",
      "cargo test",
      "pnpm --filter web e2e",
      "pnpm --filter extension e2e",
    ],
  );
});

test("--mutation adds every stryker target the weekly workflow runs", () => {
  const names = mutationChecks(pkg.scripts).map((check) => check.name);
  assert.deepEqual(names, [
    "stryker:crypto",
    "stryker:store",
    "stryker:server-auth",
    "stryker:client",
  ]);
  const workflow = readFileSync(
    new URL("../.github/workflows/weekly-mutation.yml", import.meta.url),
    "utf8",
  );
  const matrix = workflow.match(/target: \[(.*)\]/)[1].split(", ");
  assert.deepEqual(
    names.map((name) => name.slice("stryker:".length)),
    matrix,
  );
});

test("options: --mutation and --dry-run, anything else is refused", () => {
  assert.deepEqual(parseArgs([]), { mutation: false, dryRun: false });
  assert.deepEqual(parseArgs(["--mutation", "--dry-run"]), { mutation: true, dryRun: true });
  assert.throws(() => parseArgs(["--mutations"]), /unknown option --mutations/);
});

test("a failed check does not stop the ones after it, and the summary names it", () => {
  const ran = [];
  const results = runChecks(CHECKS, (check) => {
    ran.push(check.name);
    return check.name !== "cargo fmt";
  });
  assert.deepEqual(
    ran,
    CHECKS.map((check) => check.name),
  );
  assert.match(summary(results), /^FAIL {2}cargo fmt$/m);
  assert.match(summary(results), /^pass {2}web e2e$/m);
  assert.equal(summary([{ name: "web e2e", ok: null }]), "skip  web e2e");
});

test("pnpm check:deploy runs the script, and --dry-run prints the plan without running it", () => {
  assert.equal(pkg.scripts["check:deploy"], "node scripts/deploy-checks.mjs");
  const script = fileURLToPath(new URL("./deploy-checks.mjs", import.meta.url));
  const out = execFileSync(process.execPath, [script, "--dry-run", "--mutation"], {
    encoding: "utf8",
  });
  assert.match(out, /==> cargo test: cargo test \(in apps\/desktop\/src-tauri\)/);
  assert.match(out, /^skip {2}stryker:client$/m);
});
