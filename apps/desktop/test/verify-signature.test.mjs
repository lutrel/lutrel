import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = new URL("../scripts/verify-signature.sh", import.meta.url).pathname;
const run = (app) => spawnSync("bash", [script, app], { encoding: "utf8" });
const onMac = process.platform === "darwin";

test("verify-signature fails on a missing bundle", () => {
  const result = run(join(tmpdir(), "lutrel-no-such.app"));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no app bundle/);
});

// A real Developer ID build can only be checked with the certificate (docs/ops/desktop-releases.md); here the
// script must refuse what is not one.
test("verify-signature refuses an unsigned and an ad-hoc signed app", { skip: !onMac }, () => {
  const dir = mkdtempSync(join(tmpdir(), "lutrel-sign-"));
  try {
    const app = join(dir, "t.app");
    mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
    writeFileSync(
      join(app, "Contents", "Info.plist"),
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
        "<key>CFBundleExecutable</key><string>t</string>" +
        "<key>CFBundleIdentifier</key><string>test.lutrel.verify</string>" +
        "<key>CFBundlePackageType</key><string>APPL</string></dict></plist>",
    );
    const bin = join(app, "Contents", "MacOS", "t");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    chmodSync(bin, 0o755);

    const unsigned = run(app);
    assert.notEqual(unsigned.status, 0);
    assert.match(unsigned.stderr, /signature does not verify/);

    const sign = spawnSync("codesign", ["--force", "--sign", "-", "--options", "runtime", app]);
    assert.equal(sign.status, 0, String(sign.stderr));
    const adhoc = run(app);
    assert.notEqual(adhoc.status, 0);
    assert.match(adhoc.stderr, /Developer ID Application/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release.yml signs, notarises and verifies the desktop build", () => {
  const release = readFileSync(
    new URL("../../../.github/workflows/release.yml", import.meta.url),
    "utf8",
  );
  for (const name of [
    "APPLE_CERTIFICATE",
    "APPLE_CERTIFICATE_PASSWORD",
    "APPLE_SIGNING_IDENTITY",
    "APPLE_ID",
    "APPLE_PASSWORD",
    "APPLE_TEAM_ID",
  ]) {
    assert.match(release, new RegExp(`^\\s+${name}: `, "m"), `release.yml does not set ${name}`);
  }
  assert.match(release, /scripts\/verify-signature\.sh/);
  assert.match(
    release,
    /tar -xzf [^\n]*Lutrel\.app\.tar\.gz/,
    "the updater archive is not unpacked",
  );
  assert.match(
    release,
    /verify-signature\.sh "\$unpacked\/Lutrel\.app"/,
    "the unpacked app is not verified",
  );
});
