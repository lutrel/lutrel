import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  devRunnerEnv,
  touchIdEntitlements,
  touchIdSigningConfig,
} from "../scripts/touch-id-signing.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const { identifier } = JSON.parse(read("../src-tauri/tauri.conf.json"));

test("a build without a provisioning profile signs as before (no Touch ID)", () => {
  assert.equal(touchIdSigningConfig({ teamId: "ABCDE12345" }, "/e.plist"), undefined);
  assert.equal(touchIdSigningConfig({ teamId: "ABCDE12345", profile: " " }, "/e.plist"), undefined);
});

test("a profile signs with the entitlements and embeds the profile", () => {
  assert.deepEqual(
    touchIdSigningConfig({ teamId: "ABCDE12345", profile: "/p.provisionprofile" }, "/e.plist"),
    {
      bundle: {
        macOS: {
          entitlements: "/e.plist",
          files: { "embedded.provisionprofile": "/p.provisionprofile" },
        },
      },
    },
  );
});

test("a profile needs the team id", () => {
  for (const teamId of [undefined, "", "abcde12345", "ABCDE1234", "ABCDE12345; rm"]) {
    assert.throws(
      () => touchIdSigningConfig({ teamId, profile: "/p" }, "/e.plist"),
      /APPLE_TEAM_ID/,
    );
  }
});

test("the entitlements name the app's identifier as its application identifier and keychain group", () => {
  const plist = touchIdEntitlements("ABCDE12345", identifier);
  const appId = `ABCDE12345.${identifier}`;
  assert.match(
    plist,
    new RegExp(`<key>com.apple.application-identifier</key>\\s*<string>${appId}</string>`),
  );
  assert.match(
    plist,
    new RegExp(`<key>keychain-access-groups</key>\\s*<array>\\s*<string>${appId}</string>`),
  );
});

test("the release passes the profile from its secret", () => {
  const release = read("../../../.github/workflows/release.yml");
  assert.match(
    release,
    /APPLE_PROVISIONING_PROFILE: \$\{\{ secrets\.APPLE_PROVISIONING_PROFILE \}\}/,
  );
  assert.match(release, /LUTREL_PROVISIONING_PROFILE=/);
});

const devInputs = {
  identity: "Developer ID Application: Name (ABCDE12345)",
  profile: "/p.provisionprofile",
  entitlementsPath: "/e.plist",
  bundleId: identifier,
};

test("dev runs each build through the bundle runner on both Mac targets", () => {
  const env = devRunnerEnv(devInputs, "/r.sh");
  assert.equal(env.CARGO_TARGET_AARCH64_APPLE_DARWIN_RUNNER, "/r.sh");
  assert.equal(env.CARGO_TARGET_X86_64_APPLE_DARWIN_RUNNER, "/r.sh");
  assert.equal(env.LUTREL_DEV_SIGNING_IDENTITY, devInputs.identity);
  assert.equal(env.LUTREL_DEV_PROFILE, "/p.provisionprofile");
  assert.equal(env.LUTREL_DEV_ENTITLEMENTS, "/e.plist");
  assert.equal(env.LUTREL_DEV_BUNDLE_ID, identifier);
});

test("dev with a profile needs a signing identity and a runner path cargo can split", () => {
  for (const identity of [undefined, "", " "])
    assert.throws(
      () => devRunnerEnv({ ...devInputs, identity }, "/r.sh"),
      /APPLE_SIGNING_IDENTITY/,
    );
  assert.throws(() => devRunnerEnv(devInputs, "/a b/r.sh"), /whitespace/);
});

test("the dev runner signs the build into a bundle with the profile and execs it", () => {
  const dir = mkdtempSync(join(tmpdir(), "lutrel-dev-run-"));
  try {
    const script = (path, body) => {
      writeFileSync(path, `#!/bin/sh\n${body}\n`);
      chmodSync(path, 0o755);
    };
    script(join(dir, "codesign"), `echo "$@" > "${dir}/codesign.args"`);
    script(join(dir, "app"), 'echo "ran $0 $*"');
    writeFileSync(join(dir, "p.provisionprofile"), "profile");
    const result = spawnSync(
      new URL("../scripts/dev-bundle-run.sh", import.meta.url).pathname,
      [join(dir, "app"), "--flag"],
      {
        encoding: "utf8",
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          LUTREL_DEV_SIGNING_IDENTITY: "Dev Id",
          LUTREL_DEV_PROFILE: join(dir, "p.provisionprofile"),
          LUTREL_DEV_ENTITLEMENTS: "/e.plist",
          LUTREL_DEV_BUNDLE_ID: identifier,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const bundle = join(dir, "Lutrel Dev.app");
    assert.equal(result.stdout.trim(), `ran ${join(bundle, "Contents/MacOS/app")} --flag`);
    assert.equal(
      readFileSync(join(bundle, "Contents/embedded.provisionprofile"), "utf8"),
      "profile",
    );
    const plist = readFileSync(join(bundle, "Contents/Info.plist"), "utf8");
    assert.match(
      plist,
      new RegExp(`<key>CFBundleIdentifier</key>\\s*<string>${identifier}</string>`),
    );
    assert.match(plist, /<key>CFBundleExecutable<\/key>\s*<string>app<\/string>/);
    assert.equal(
      readFileSync(join(dir, "codesign.args"), "utf8").trim(),
      `--force --sign Dev Id --entitlements /e.plist ${bundle}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
