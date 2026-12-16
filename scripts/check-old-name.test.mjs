import assert from "node:assert/strict";
import { test } from "node:test";
import { ALLOWLIST, check } from "./check-old-name.mjs";

test("flags the name in any case and reports path:line", () => {
  const files = { "a.ts": "ok\nimport PassMgr", "b.ts": "PASSMGR", "c.ts": "lutrel" };
  assert.deepEqual(
    check(Object.keys(files), (file) => files[file], []),
    ["a.ts:2", "b.ts:1"],
  );
});

test("skips allowlisted files", () => {
  const files = { "README.md": "formerly passmgr", "x.ts": "passmgr" };
  assert.deepEqual(
    check(Object.keys(files), (file) => files[file], [{ file: "README.md", reason: "r" }]),
    ["x.ts:1"],
  );
});

test("every allowlist entry has a reason", () => {
  for (const entry of ALLOWLIST) assert.ok(entry.reason.length > 0, entry.file);
});
