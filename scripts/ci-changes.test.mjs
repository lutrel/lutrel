import assert from "node:assert/strict";
import { test } from "node:test";
import { AREAS, affectedBase, decide } from "./ci-changes.mjs";

const none = Object.fromEntries(AREAS.map((area) => [area, false]));
const all = Object.fromEntries(AREAS.map((area) => [area, true]));
const known = { full: false, base: "abc", baseKnown: true };

test("docs and Markdown alone run nothing", () => {
  assert.deepEqual(
    decide({
      ...known,
      files: ["docs/testing.md", "docs/img/flow.png", "README.md", "apps/web/CLAUDE.md"],
    }),
    none,
  );
});

test("any other file runs the code checks", () => {
  assert.deepEqual(decide({ ...known, files: ["LICENSE"] }), { ...none, code: true });
  assert.deepEqual(decide({ ...known, files: ["apps/mobile/app.json"] }), { ...none, code: true });
});

test("a PR or push never runs desktop or the E2E suites, whatever it touches", () => {
  for (const file of [
    "apps/desktop/src-tauri/src/main.rs",
    "apps/web/src/main.tsx",
    "apps/extension/src/background.ts",
    "apps/server/src/index.ts",
    "packages/crypto/src/index.ts",
    "pnpm-lock.yaml",
    "docker-compose.test.yml",
    ".github/workflows/ci.yml",
    ".github/workflows/e2e.yml",
    ".github/workflows/changes.yml",
    "scripts/ci-changes.mjs",
  ]) {
    assert.deepEqual(decide({ ...known, files: [file] }), { ...none, code: true }, file);
  }
});

test("a push without a known base runs the code checks only", () => {
  const docsOnly = ["docs/testing.md"];
  assert.deepEqual(decide({ full: false, base: "", baseKnown: false, files: docsOnly }), {
    ...none,
    code: true,
  });
  assert.deepEqual(decide({ full: false, base: "abc", baseKnown: false, files: docsOnly }), {
    ...none,
    code: true,
  });
});

test("a full run (release tag or manual dispatch) runs everything", () => {
  assert.deepEqual(decide({ full: true, base: "abc", baseKnown: true, files: ["docs/a.md"] }), all);
  assert.deepEqual(decide({ full: true, base: "", baseKnown: false, files: [] }), all);
});

test("turbo gets the base only when every change is inside a workspace package", () => {
  assert.equal(
    affectedBase({
      ...known,
      files: ["apps/web/src/main.tsx", "packages/crypto/src/index.ts", "docs/a.md"],
    }),
    "abc",
  );
  assert.equal(affectedBase({ ...known, files: ["infra/redis/package.json"] }), "abc");
  for (const file of [
    "pnpm-lock.yaml",
    "turbo.json",
    ".github/workflows/ci.yml",
    "scripts/x.mjs",
    "apps/foo",
  ]) {
    assert.equal(affectedBase({ ...known, files: ["apps/web/src/main.tsx", file] }), "", file);
  }
});

test("a full run or a push without a known base gives turbo no base", () => {
  const files = ["apps/web/src/main.tsx"];
  assert.equal(affectedBase({ full: true, base: "abc", baseKnown: true, files }), "");
  assert.equal(affectedBase({ full: false, base: "", baseKnown: false, files }), "");
  assert.equal(affectedBase({ full: false, base: "abc", baseKnown: false, files }), "");
});
