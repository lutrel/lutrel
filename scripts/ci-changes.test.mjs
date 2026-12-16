import assert from "node:assert/strict";
import { test } from "node:test";
import { AREAS, affectedBase, areas, decide } from "./ci-changes.mjs";

const none = Object.fromEntries(AREAS.map((area) => [area, false]));
const all = Object.fromEntries(AREAS.map((area) => [area, true]));

test("docs and Markdown alone run nothing", () => {
  assert.deepEqual(
    areas(["docs/testing.md", "docs/img/flow.png", "README.md", "apps/web/CLAUDE.md"]),
    none,
  );
});

test("any other file runs the code checks", () => {
  assert.deepEqual(areas(["LICENSE"]), { ...none, code: true });
  assert.deepEqual(areas(["apps/mobile/app.json"]), { ...none, code: true });
});

test("the server runs the web and extension E2E, which boot it", () => {
  assert.deepEqual(areas(["apps/server/src/index.ts"]), {
    ...none,
    code: true,
    web: true,
    extension: true,
  });
});

test("the web app runs desktop, which bundles it, and both E2E suites", () => {
  assert.deepEqual(areas(["apps/web/src/main.tsx"]), all);
});

test("the extension runs only its own E2E", () => {
  assert.deepEqual(areas(["apps/extension/src/background.ts"]), {
    ...none,
    code: true,
    extension: true,
  });
});

test("the desktop app runs only its own build", () => {
  assert.deepEqual(areas(["apps/desktop/src-tauri/src/main.rs"]), {
    ...none,
    code: true,
    desktop: true,
  });
});

test("packages, install files and the decider itself run everything", () => {
  for (const file of [
    "packages/crypto/src/index.ts",
    "pnpm-lock.yaml",
    "package.json",
    "pnpm-workspace.yaml",
    "turbo.json",
    ".node-version",
    ".bun-version",
    "patches/foo.patch",
    ".github/workflows/changes.yml",
    "scripts/ci-changes.mjs",
  ]) {
    assert.deepEqual(areas([file]), all, file);
  }
});

test("a workflow runs the jobs it defines", () => {
  assert.deepEqual(areas([".github/workflows/ci.yml"]), { ...none, code: true, desktop: true });
  assert.deepEqual(areas([".github/workflows/e2e.yml"]), {
    ...none,
    code: true,
    web: true,
    extension: true,
  });
});

test("the shared setup actions run both E2E suites, which use them", () => {
  assert.deepEqual(areas([".github/actions/setup/action.yml"]), {
    ...none,
    code: true,
    web: true,
    extension: true,
  });
});

test("the E2E stack's images and compose file run both E2E suites", () => {
  for (const file of [
    "Dockerfile.web",
    "Dockerfile.server",
    "docker-compose.test.yml",
    "Caddyfile",
    ".dockerignore",
  ]) {
    assert.deepEqual(areas([file]), { ...none, code: true, web: true, extension: true }, file);
  }
});

test("a release or a push without a known base runs everything", () => {
  const docsOnly = ["docs/testing.md"];
  assert.deepEqual(decide({ release: true, base: "abc", baseKnown: true, files: docsOnly }), all);
  assert.deepEqual(decide({ release: false, base: "", baseKnown: false, files: docsOnly }), all);
  assert.deepEqual(decide({ release: false, base: "abc", baseKnown: false, files: docsOnly }), all);
  assert.deepEqual(decide({ release: false, base: "abc", baseKnown: true, files: docsOnly }), none);
});

test("turbo gets the base only when every change is inside a workspace package", () => {
  const known = { release: false, base: "abc", baseKnown: true };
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

test("a release or a push without a known base gives turbo no base", () => {
  const files = ["apps/web/src/main.tsx"];
  assert.equal(affectedBase({ release: true, base: "abc", baseKnown: true, files }), "");
  assert.equal(affectedBase({ release: false, base: "", baseKnown: false, files }), "");
  assert.equal(affectedBase({ release: false, base: "abc", baseKnown: false, files }), "");
});
