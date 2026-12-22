import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { cspWithServer, serverConfig, serverOrigin } from "../scripts/server-origin.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
// The web app's styles: globals.css and the ui-shared files it imports.
const css = [
  "ui/src/styles/globals.css",
  "ui-shared/src/tokens/theme.css",
  "ui-shared/src/tokens/presets.css",
]
  .map((path) => read(`../../../packages/${path}`))
  .join("\n");
// A Tailwind rounded-<step> in px, from the one --radius base and the one step defined on it.
function roundedPx(step) {
  const defined = (name) => {
    const values = [...css.matchAll(new RegExp(`^\\s*--${name}:\\s*([^;]+);`, "gm"))].map(
      (m) => m[1],
    );
    assert.equal(values.length, 1, `--${name} is defined once`);
    return values[0];
  };
  const base = defined("radius").match(/^([\d.]+)rem$/);
  const offset = defined(`radius-${step}`).match(/^calc\(var\(--radius\) \+ (\d+)px\)$/);
  assert.ok(base && offset, "--radius is in rem and the step is --radius plus px");
  return Number(base[1]) * 16 + Number(offset[1]);
}
const conf = JSON.parse(read("../src-tauri/tauri.conf.json"));
const capabilityDir = new URL("../src-tauri/capabilities/", import.meta.url);
const capabilities = readdirSync(capabilityDir)
  .filter((name) => name.endsWith(".json"))
  .map((name) => JSON.parse(readFileSync(new URL(name, capabilityDir), "utf8")));

// The only Tauri API the web content may reach: its session in the keychain, its Touch ID item and SQL on its
// own databases. A new one is a security review.
const KEYCHAIN_COMMANDS = ["session_clear", "session_load", "session_store"];
const TOUCH_ID_COMMANDS = [
  "biometric_available",
  "biometric_enroll",
  "biometric_remove",
  "biometric_unlock",
];
// The secret key (ADR 0008 D4): the quick access panel reads it for its server login, never writes or deletes.
const SECRET_KEY_COMMANDS = ["secret_key_delete", "secret_key_read", "secret_key_write"];
const DATABASE_COMMANDS = ["db_close", "db_delete", "db_exists", "db_query"];
const QUIT_COMMANDS = ["app_quit"];
// Cmd+O opens only http(s) URLs (`web_url` in quick_access.rs).
const QUICK_ACCESS_COMMANDS = ["open_url", "quick_access_close", "quick_access_ready"];
// The clear leaves a newer copy alone (`clear_if_unchanged` in clipboard.rs); the panel's runs in the shell.
const CLIPBOARD_COMMANDS = ["clipboard_change_count", "clipboard_clear", "clipboard_clear_after"];
const DEVICE_COMMANDS = ["device_name"];
// Confirming a pairing needs the code the extension shows and the shell's own Touch ID prompt
// (native_messaging/app.rs `confirm`).
const PAIRING_COMMANDS = [
  "native_pairing_cancel",
  "native_pairing_confirm",
  "native_pairing_revoke",
  "native_pairings_list",
];
const COMMANDS = [
  ...CLIPBOARD_COMMANDS,
  ...DATABASE_COMMANDS,
  ...DEVICE_COMMANDS,
  ...KEYCHAIN_COMMANDS,
  ...PAIRING_COMMANDS,
  ...QUICK_ACCESS_COMMANDS,
  ...QUIT_COMMANDS,
  ...SECRET_KEY_COMMANDS,
  ...TOUCH_ID_COMMANDS,
].sort();
// What each window's page may call. The quick access panel reads the main window's session and unlocks; it
// never writes or deletes a secret key, enrols Touch ID, deletes a database, pairs an extension or quits (apps/desktop/CLAUDE.md, Quick access).
const PANEL_ONLY = ["clipboard_clear_after", "quick_access_close", "quick_access_ready"];
const WINDOW_COMMANDS = {
  main: COMMANDS.filter((command) => !PANEL_ONLY.includes(command)),
  "quick-access": [
    ...KEYCHAIN_COMMANDS,
    "biometric_available",
    "biometric_remove",
    "biometric_unlock",
    "db_close",
    "db_exists",
    "db_query",
    "clipboard_clear_after",
    "device_name",
    "secret_key_read",
    ...QUICK_ACCESS_COMMANDS,
  ].sort(),
};
const quoted = (list) => [...list.matchAll(/"(\w+)"/g)].map((match) => match[1]).sort();

test("each window's web content gets its own commands and nothing else", () => {
  assert.deepEqual(
    capabilities.map((capability) => capability.identifier),
    conf.app.security.capabilities,
  );
  assert.deepEqual(
    [...new Set(Object.values(WINDOW_COMMANDS).flat())].sort(),
    COMMANDS,
    "a command no window is granted",
  );
  for (const capability of capabilities) {
    assert.deepEqual(capability.windows, [capability.identifier]);
    assert.deepEqual(
      [...capability.permissions].sort(),
      WINDOW_COMMANDS[capability.identifier].map(
        (command) => `allow-${command.replaceAll("_", "-")}`,
      ),
      `${capability.identifier} grants other permissions`,
    );
    assert.equal(
      capability.remote,
      undefined,
      `${capability.identifier} opens IPC to a remote origin`,
    );
  }
  assert.notEqual(conf.app.withGlobalTauri, true);
});

test("the shell declares and handles exactly the granted commands, the web shell and the store call them", () => {
  assert.deepEqual(
    quoted(read("../src-tauri/build.rs").match(/commands = &\[([^\]]*)\]/)[1]),
    COMMANDS,
  );
  const handler = read("../src-tauri/src/main.rs").match(/generate_handler!\[([^\]]*)\]/)[1];
  assert.deepEqual(
    handler
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean)
      .sort(),
    COMMANDS,
  );
  const web = read("../../web/src/lib/desktop-shell.ts");
  assert.deepEqual(
    [...new Set([...web.matchAll(/invoke(?:<[^>]+>)?\("(\w+)"/g)].map((match) => match[1]))].sort(),
    [
      ...CLIPBOARD_COMMANDS,
      ...DEVICE_COMMANDS,
      ...KEYCHAIN_COMMANDS,
      ...PAIRING_COMMANDS,
      ...QUICK_ACCESS_COMMANDS,
      ...QUIT_COMMANDS,
      ...SECRET_KEY_COMMANDS,
      ...TOUCH_ID_COMMANDS,
    ].sort(),
  );
  const driver = read("../../../packages/store/src/drivers/ipc.ts");
  assert.deepEqual(
    [...new Set([...driver.matchAll(/\(this\.invoke, "(\w+)"/g)].map((match) => match[1]))].sort(),
    DATABASE_COMMANDS,
  );
});

test("the store's IPC driver tags blobs and big integers as the shell does", () => {
  const rust = read("../src-tauri/src/databases.rs");
  const driver = read("../../../packages/store/src/drivers/ipc.ts");
  for (const tag of ["BLOB_TAG", "BIGINT_TAG"]) {
    const value = (source, pattern) => source.match(pattern)?.[1];
    assert.equal(
      value(driver, new RegExp(`export const ${tag} = "([^"]+)";`)),
      value(rust, new RegExp(`pub const ${tag}: &str = "([^"]+)";`)),
    );
  }
});

test("the updater and the global shortcut are the only plugins linked, the updater's feed and key come from the build env", () => {
  const cargo = read("../src-tauri/Cargo.toml");
  assert.deepEqual(
    [...cargo.matchAll(/^(tauri-plugin-[\w-]+)\s*=/gm)].map((match) => match[1]),
    ["tauri-plugin-updater", "tauri-plugin-global-shortcut"],
  );
  // The web content reaches neither: the first test keeps their permissions out of the capability.
  const updater = conf.plugins.updater;
  assert.deepEqual(updater, { pubkey: "", requireSignedVersion: true });
  const env = [...read("../src-tauri/src/updates.rs").matchAll(/option_env!\(\s*"(\w+)"\s*\)/g)]
    .map((match) => match[1])
    .sort();
  assert.deepEqual(env, ["LUTREL_UPDATER_ENDPOINT", "LUTREL_UPDATER_PUBKEY"]);
  assert.deepEqual(
    quoted(read("../src-tauri/build.rs").match(/updater_env = \[([^\]]*)\]/)[1]),
    env,
  );
  const release = read("../../../.github/workflows/release.yml");
  for (const name of env) {
    assert.match(release, new RegExp(`^\\s+${name}: `, "m"), `release.yml does not set ${name}`);
  }
});

test("the native messaging host lets in the extension's gecko id and the Chrome ids of the build env", () => {
  const ids = read("../src-tauri/src/native_messaging/extension_ids.rs");
  const gecko = read("../../extension/scripts/manifest.ts").match(/gecko: \{ id: "([^"]+)"/)[1];
  assert.equal(ids.match(/pub const FIREFOX_EXTENSION_ID: &str = "([^"]+)";/)[1], gecko);
  const mod = read("../src-tauri/src/native_messaging/mod.rs");
  const env = [...mod.matchAll(/option_env!\(\s*"(\w+)"\s*\)/g)].map((match) => match[1]);
  assert.deepEqual(env, ["LUTREL_CHROME_EXTENSION_IDS"]);
  const build = read("../src-tauri/build.rs");
  assert.match(build, /env::var\("LUTREL_CHROME_EXTENSION_IDS"\)/);
  assert.match(build, /rerun-if-env-changed=LUTREL_CHROME_EXTENSION_IDS"/);
  const release = read("../../../.github/workflows/release.yml");
  assert.match(release, /^\s+LUTREL_CHROME_EXTENSION_IDS: /m, "release.yml does not set it");
  // The bundler ships every src/bin target next to the app, where the app looks for the host.
  const host = mod.match(/pub const HOST_BINARY: &str = "([^"]+)";/)[1];
  assert.ok(readdirSync(new URL("../src-tauri/src/bin/", import.meta.url)).includes(`${host}.rs`));
});

test("the keychain services and the host's socket are named after the app's bundle id", () => {
  const service = (path) => read(path).match(/const SERVICE: &str = "([^"]+)";/)[1];
  const channel = read("../src-tauri/src/native_messaging/channel.rs");
  assert.equal(channel.match(/pub const APP_IDENTIFIER: &str = "([^"]+)";/)[1], conf.identifier);
  assert.equal(service("../src-tauri/src/session_keychain.rs"), conf.identifier);
  assert.equal(service("../src-tauri/src/touch_id.rs"), `${conf.identifier}.touch-id`);
  assert.equal(service("../src-tauri/src/secret_keychain.rs"), `${conf.identifier}.secret-key`);
});

test("the window loads the bundled web build, not a hosted site", () => {
  assert.equal(conf.build.frontendDist, "../../web/dist");
  assert.equal(conf.build.devUrl, undefined);
  for (const window of conf.app.windows) assert.equal(window.url, undefined);
});

test("quick access is its own transparent, borderless window, built by the shell on the shortcut", () => {
  assert.deepEqual(
    conf.app.windows.map((window) => window.label),
    Object.keys(WINDOW_COMMANDS),
  );
  const rust = read("../src-tauri/src/quick_access.rs");
  const label = rust.match(/pub\(crate\) const WINDOW: &str = "([^"]+)";/)[1];
  const web = read("../../web/src/lib/desktop-shell.ts");
  assert.equal(web.match(/export const QUICK_ACCESS_WINDOW = "([^"]+)";/)[1], label);
  const panel = conf.app.windows.find((window) => window.label === label);
  assert.equal(panel.create, false, "the page and its keys exist only while the panel is open");
  assert.equal(panel.visible, false);
  assert.equal(panel.transparent, true);
  assert.equal(panel.decorations, false);
  assert.equal(panel.alwaysOnTop, true);
  assert.equal(panel.skipTaskbar, true);
  assert.ok(panel.windowEffects.effects.length > 0, "no blur behind the panel");
  // macOS shadows a transparent window by its rectangle: a dark fringe around the rounded corners (PB-186).
  assert.equal(panel.shadow, false);
  // A focused webview makes wry activate Lutrel when it is built, and macOS then shows the main window too.
  assert.equal(panel.focus, false);
  // The blur's corners and the page's must match, or the corners show the blur or the page past the other.
  const page = read("../../web/src/features/quick-access/QuickAccess.tsx");
  assert.match(page, /<main[^>]*className="[^"]*\brounded-2xl\b/);
  assert.equal(panel.windowEffects.radius, roundedPx("2xl"));
  // Transparent webviews on macOS: App Store builds can't use it (apps/desktop/CLAUDE.md, Quick access).
  assert.equal(conf.app.macOSPrivateApi, true);
  assert.match(read("../src-tauri/Cargo.toml"), /^tauri = \{[^}]*"macos-private-api"/m);
});

test("the web build always gets a server URL (the tRPC client throws without one)", () => {
  for (const command of [conf.build.beforeDevCommand.script, conf.build.beforeBuildCommand]) {
    assert.match(command, /VITE_SERVER_URL=\$\{VITE_SERVER_URL:-[^}]+\} /);
  }
});

// Plus the website icons host: the web app loads icons through its own /icons/ route (COEP require-corp),
// which tauri:// doesn't have, so the shell's web build fetches them from DuckDuckGo directly.
// Plus Tauri's IPC origins in connect-src, else invoke falls back to the slower postMessage bridge.
test("the CSP is the web app's (Caddyfile), plus the icons host and the IPC sources", () => {
  const web = read("../../../Caddyfile").match(/Content-Security-Policy "([^"]+)"/)[1];
  assert.equal(
    conf.app.security.csp,
    web
      .replace(/img-src ([^;]*);/, "img-src $1 https://icons.duckduckgo.com;")
      .replace(/connect-src ([^;]*);/, "connect-src $1 ipc: http://ipc.localhost;"),
  );
});

const directives = (csp) =>
  new Map(
    csp.split(";").map((directive) => {
      const [name, ...sources] = directive.trim().split(/\s+/);
      return [name, sources];
    }),
  );

test("a build with a server adds its origin to connect-src and nothing else", () => {
  const csp = conf.app.security.csp;
  const merge = serverConfig(csp, "https://pass.example.com/trpc");
  assert.deepEqual(Object.keys(merge), ["app"]);
  assert.deepEqual(Object.keys(merge.app), ["security"]);
  assert.deepEqual(Object.keys(merge.app.security), ["csp"]);
  const base = directives(csp);
  const withServer = directives(merge.app.security.csp);
  assert.deepEqual([...withServer.keys()], [...base.keys()]);
  for (const [name, sources] of base) {
    const expected = name === "connect-src" ? [...sources, "https://pass.example.com"] : sources;
    assert.deepEqual(withServer.get(name), expected, name);
  }
  assert.equal(serverConfig(csp, undefined), undefined);
  assert.equal(serverConfig(csp, " "), undefined);
  assert.equal(cspWithServer(csp, undefined), csp);
});

test("the server URL must be https (http only on this machine) and gives its origin", () => {
  assert.equal(serverOrigin("https://Pass.Example.com:443/trpc"), "https://pass.example.com");
  assert.equal(serverOrigin("http://localhost:3000/trpc"), "http://localhost:3000");
  assert.equal(serverOrigin("http://127.0.0.1:3000/trpc"), "http://127.0.0.1:3000");
  for (const url of [
    "/trpc",
    "http://pass.example.com/trpc",
    "https://user:pw@pass.example.com/trpc",
    "ws://pass.example.com",
    "https://pass.example.com; script-src *",
  ]) {
    assert.throws(() => serverOrigin(url), /VITE_SERVER_URL/, url);
  }
});

test("dev, build and the release build go through the wrapper that adds the server to the CSP", () => {
  const pkg = JSON.parse(read("../package.json"));
  assert.equal(pkg.scripts.dev, "node --env-file-if-exists=.env scripts/tauri.mjs dev");
  // a release must never pick up a local dev server from apps/desktop/.env
  assert.equal(pkg.scripts.build, "node scripts/tauri.mjs build");
  const release = read("../../../.github/workflows/release.yml");
  assert.doesNotMatch(release, /cargo tauri build/);
  assert.match(release, /node scripts\/tauri\.mjs build /);
  assert.match(release, /^\s+VITE_SERVER_URL: /m, "release.yml does not set VITE_SERVER_URL");
});

test("the shell sends the quit event the web app listens for", () => {
  const rust = read("../src-tauri/src/main.rs").match(/const QUIT_EVENT: &str = "([^"]+)";/)[1];
  const web = read("../../web/src/lib/desktop-shell.ts").match(
    /export const DESKTOP_QUIT_EVENT = "([^"]+)";/,
  )[1];
  assert.equal(rust, web);
});

test("the shell sends the lock event the web app listens for", () => {
  const rust = read("../src-tauri/src/main.rs").match(/const LOCK_EVENT: &str = "([^"]+)";/)[1];
  const web = read("../../web/src/lib/desktop-shell.ts").match(
    /export const DESKTOP_LOCK_EVENT = "([^"]+)";/,
  )[1];
  assert.equal(rust, web);
});

test("the shell sends the pairing events the web app listens for", () => {
  const rust = read("../src-tauri/src/native_pairing.rs");
  const web = read("../../web/src/lib/desktop-shell.ts");
  for (const [name, constant] of [
    ["PAIRING_EVENT", "NATIVE_PAIRING_EVENT"],
    ["PAIRING_END_EVENT", "NATIVE_PAIRING_END_EVENT"],
  ]) {
    assert.equal(
      rust.match(new RegExp(`const ${name}: &str = "([^"]+)";`))?.[1],
      web.match(new RegExp(`export const ${constant} = "([^"]+)";`))?.[1],
      constant,
    );
  }
});

test("the shell sends the quick access events the web app listens for", () => {
  const web = read("../../web/src/lib/desktop-shell.ts");
  for (const [path, name, constant] of [
    ["../src-tauri/src/quick_access.rs", "BLUR_EVENT", "QUICK_ACCESS_BLUR_EVENT"],
    ["../src-tauri/src/main.rs", "SESSION_STORED_EVENT", "DESKTOP_SESSION_STORED_EVENT"],
  ]) {
    assert.equal(
      read(path).match(new RegExp(`const ${name}: &str = "([^"]+)";`))?.[1],
      web.match(new RegExp(`export const ${constant} = "([^"]+)";`))?.[1],
      constant,
    );
  }
});
