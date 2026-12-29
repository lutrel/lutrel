# apps/desktop

macOS desktop app: a Tauri 2 shell around the bundled `apps/web` build, with a tray icon.
Cross-cutting rules are in the root `AGENTS.md`.

## Commands

Needs Rust and the Tauri CLI once: `cargo install tauri-cli --version "^2" --locked`.

```bash
pnpm --filter desktop dev     # builds apps/web, opens the window (built-in server, http://127.0.0.1:1430)
pnpm --filter desktop build   # builds apps/web, then src-tauri/target/release/bundle/macos/Lutrel.app (unsigned unless the APPLE_* env is set, never updates)
pnpm --filter desktop test    # config checks (node --test test/), run by pnpm test
cd apps/desktop/src-tauri && cargo fmt --check && cargo test   # Rust format, then unit tests (tests need apps/web/dist: build first)
```

The root `pnpm build` leaves it out (`--filter=!desktop`): it needs Rust and macOS, so the `desktop` job in
`.github/workflows/ci.yml` (macOS runner) builds it and runs `cargo fmt --check` and `cargo test`, only on releases
and manual `workflow_dispatch` runs, never on PRs (`docs/testing.md`, CI gating). Locally: `pnpm check:deploy`.

## Signing

The release job Developer ID signs (hardened runtime) and notarises the app from the `APPLE_*` env that Tauri reads;
`scripts/verify-signature.sh [app]` checks the result (`codesign --verify --deep --strict`, Developer ID authority,
runtime flag, stapled ticket, `spctl --assess`) and runs in the release after the build, on the app and on the
one unpacked from the updater `Lutrel.app.tar.gz`. Certificates and passwords are never in git: GitHub secrets /
your keychain, listed in `docs/ops/desktop-releases.md` (Apple signing). The signed run itself is manual;
`test/verify-signature.test.mjs` covers the refusal paths and pins the env in
`release.yml`. The updater key is separate (Updates).

## Web build

- `frontendDist` is `apps/web/dist`: the code is installed once with the app, not fetched from a host on every load
  (`docs/security/web-served-code-trust.md`, Closing the gap). Never point the window at a hosted URL (`devUrl` or a
  window `url`); `test/shell-config.test.mjs` fails on it.
- `beforeDevCommand` / `beforeBuildCommand` build web. `VITE_SERVER_URL` passes through from the environment and
  defaults to `/trpc`: without one the web app's tRPC client throws at startup, local vaults included; such a build
  has no account sync.
- Sync with an account: build with `VITE_SERVER_URL` set to the server's tRPC URL (`https://pass.example.com/trpc`;
  plain HTTP only to `localhost` / `127.0.0.1`, e.g. `VITE_SERVER_URL=http://localhost:3000/trpc pnpm --filter
  desktop dev`, or set it in the git-ignored `apps/desktop/.env`, which `dev` loads and `build` never does, so it
  works from `pnpm dev` too). `dev` and `build` run `scripts/tauri.mjs`, which passes `cargo tauri` a `--config`
  that adds that URL's origin to the CSP's `connect-src` (tRPC calls and the SSE record stream); the CSP is compiled
  into the app, so the origin is fixed at build. The release sets it from the repository variable `DESKTOP_SERVER_URL`
  (`docs/ops/desktop-releases.md`). The server's `CORS_ORIGIN` must list `tauri://localhost` (the production
  compose does; `cargo tauri dev` is `http://127.0.0.1:1430`, both in the server's dev defaults).
- Origin `tauri://localhost`: WebAuthn PRF can never work there (it needs the HTTPS rpId domain, PB-115), so the web
  app unlocks with Touch ID through the app's keychain instead (Touch ID below; `apps/web/src/lib/desktop-shell.ts`,
  `biometricSupport`; Tauri sets `window.isTauri`) and registers no service worker.

## Security

- The web content gets the session keychain, secret key, Touch ID, database, quick access, clipboard, device name and
  extension pairing commands and nothing else. The quick access panel's window has its own, smaller capability
  (`capabilities/quick-access.json`, Quick access below); the main window's `capabilities/main.json` grants
  `allow-session-store` / `-load` / `-clear`, `allow-secret-key-read` / `-write` / `-delete`,
  `allow-biometric-available` / `-enroll` / `-unlock` / `-remove`,
  `allow-db-query` / `-exists` / `-close` / `-delete`, `allow-app-quit`, `allow-open-url`,
  `allow-clipboard-change-count` / `-clear`, `allow-device-name`, `allow-native-pairing-confirm` / `-cancel` /
  `-revoke`, `allow-native-pairings-list` (declared in `build.rs`, `AppManifest::commands`); no plugin
  permission is granted (the updater and the global shortcut run in Rust only), no `withGlobalTauri`
  (`@tauri-apps/api` `invoke` uses Tauri's internal bridge). `test/shell-config.test.mjs` pins the list in the
  capabilities, `build.rs`, `generate_handler!`, the web shell's keychain, secret key, Touch ID, quick access,
  clipboard and device name calls and the store's IPC driver's database calls. A new
  command needs its own permission, that test's list changed, and a Rust unit test.
- CSP, COOP and `nosniff` mirror the `Caddyfile` (CSP pinned by `test/shell-config.test.mjs`), except that
  `connect-src` adds Tauri's IPC sources `ipc: http://ipc.localhost` (else `invoke` logs a CSP error and falls back
  to the slower postMessage bridge) and `img-src` adds `https://icons.duckduckgo.com`: `tauri://` has no `/icons/`
  route, so the web build fetches website icons from DuckDuckGo directly in the shell
  (`apps/web/src/lib/website-icons.ts`). A build with a server adds its origin, and only it, to
  `connect-src` (`scripts/server-origin.mjs`; the test fails on any other change to the CSP). COEP stays
  `credentialless` (the web sends `require-corp`): WebKit ignores it, and on `tauri://` it never exposes
  `SharedArrayBuffer` even when isolated, so the shell's vaults need their own storage fix either way. Tauri adds
  hashes to the CSP for its own scripts; `dangerousDisableAssetCspModification: ["style-src"]` keeps it off
  `style-src`, where a hash would void `'unsafe-inline'`.

## Session in the keychain

`src/session_keychain.rs`: one macOS keychain item (`keyring`, service `com.lutrel.pass.desktop`, account
`session`) holds the unlocked profile's id and its login bundle (account key + server session), so a restart reopens
the vault without the password; flow in `docs/architecture/auth.md` (Session modes), exposure in
`docs/security/threat-model-inputs.md`. A load for another profile gets nothing, a clear for another profile leaves it.
The logic runs on a `SecretSlot` trait, so the unit tests never touch the real keychain.

## Secret keys in the keychain

`src/secret_keychain.rs`: each profile's secret key (ADR 0008 D4) is a keychain item of its own, never in the profile
files. Commands `secret_key_read(profileId)` (`null` without an item), `secret_key_write(profileId, secretKey)`
(base64) and `secret_key_delete(profileId)`; the web app hands them to `ProfileStore` as its `SecretKeyStorage`
(`desktopSecretKeys` in `apps/web/src/lib/desktop-shell.ts`).

- Which keychain: a write and delete of a throwaway data protection item, per command. It passes: a data protection
  item (service `com.lutrel.pass.desktop.secret-key`, account = profile id, `WhenUnlockedThisDeviceOnly`, no
  biometry; needs the signing under Touch ID, not Touch ID itself). It fails: a login keychain item (service
  `com.lutrel.pass.desktop`, account `secret-key:<profileId>`). A data protection write removes the login copy;
  delete clears both.
- Write and delete are the main window's only. The quick access panel reads, so the server login of its password
  unlock goes out with the key.
- The logic runs on `SecretKeyKeychains`, so the unit tests never touch a real keychain.

## Touch ID

`src/biometric_keychain.rs` (logic, on a `TouchIdStore` trait so the unit tests never touch the keychain) and
`src/touch_id.rs` (macOS): per profile, a 32-byte random secret in a data protection keychain item (service
`com.lutrel.pass.desktop.touch-id`, account = profile id) with `kSecAccessControlBiometryCurrentSet` and
`WhenPasscodeSetThisDeviceOnly`. The web app makes the secret, wraps the account key with it like a PRF output and
keeps the wrap in the profile database (`desktopTouchId` in `apps/web/src/lib/desktop-shell.ts`, flow in
`docs/architecture/auth.md`, Desktop Touch ID unlock); neither half opens anything alone. The page also derives the
device key from the secret (Ed25519 + ML-DSA-65, never stored) and signs device logins with both, so a linked profile is
online after a Touch ID unlock (ADR 0004); the shell's commands stay as they are.

- Commands: `biometric_available()` (LocalAuthentication can use Touch ID and the app can write and delete a
  throwaway item in the data protection keychain; a read probe passed on unsigned dev builds whose writes then failed),
  `biometric_enroll(profileId, secret)` (base64 of 32 bytes; replaces the item),
  `biometric_unlock(profileId)` (the Touch ID prompt; the secret, or `null` when the item is gone, for example
  invalidated by a change of the enrolled fingerprints, then also deleted; a cancelled or failed prompt is an error
  and keeps it),
  `biometric_remove(profileId)`. Enroll and unlock are async commands: a sync one runs on the main thread.
- Signing: macOS opens the data protection keychain only to an app whose application identifier its embedded
  provisioning profile allows. `scripts/tauri.mjs` signs with `scripts/touch-id-signing.mjs`'s entitlements
  (`com.apple.application-identifier`, `keychain-access-groups`: `<APPLE_TEAM_ID>.com.lutrel.pass.desktop`)
  and embeds the profile when `LUTREL_PROVISIONING_PROFILE` (its path) is set; the release decodes it from the
  secret `APPLE_PROVISIONING_PROFILE` (`docs/ops/desktop-releases.md`). Without it `biometric_available`
  is false and the app is password only.
- Dev: `cargo tauri dev` runs a bare binary, which can't carry a profile. With `LUTREL_PROVISIONING_PROFILE`,
  `APPLE_TEAM_ID` and `APPLE_SIGNING_IDENTITY` (a certificate the profile lists; `.env`, see `.env.example` and
  `README.md`), `scripts/tauri.mjs` makes cargo run each build through `scripts/dev-bundle-run.sh`
  (`devRunnerEnv`): it copies the binary into `target/debug/Lutrel Dev.app` with the profile, signs that with the
  entitlements and execs it, so the app stays the process `cargo tauri dev` kills on a rebuild. The native host is
  not copied (dev never builds it). Covered by `test/touch-id-signing.test.mjs` with a fake `codesign`.

## Databases

`src/databases.rs`: the store's SQLite databases live on disk through the app (`rusqlite`, bundled SQLite), since
sqlocal can only keep them in memory on `tauri://` (no `SharedArrayBuffer`). One connection per database name,
file `<app data dir>/databases/<name>.db` (`~/Library/Application Support/com.lutrel.pass.desktop/databases/`),
directory 0700, files 0600 (SQLite gives `-wal` / `-shm` the same mode). WAL, `synchronous=FULL`, 5 s busy timeout.

- Commands mirror the store's `SqlDriver` (`packages/store/src/driver.ts`): `db_query(name, sql, params, method)`,
  `method` `run` | `all` | `values` | `get`, returns `{ rows }`: positional arrays, the first row or `null` for
  `get`, `[]` for `run`. One statement per call. The database opens (and is created) on its first query.
  `db_exists(name)` never opens or creates anything; `db_close(name)`; `db_delete(name)` closes it and removes the
  file with its `-wal` / `-shm` / `-journal`.
- Transactions are `BEGIN` / `COMMIT` / `ROLLBACK` statements on that one connection, so the JS driver serializes
  every query per database, as `packages/store/src/drivers/native.ts` does. Connections are per page (webview label):
  the quick access panel's page has its own, beside the main window's (WAL and the busy timeout order them). A page
  load (each lock reloads) rolls back and closes that page's connections (`on_page_load` in `src/main.rs`), the
  panel's window going closes its own; `db_delete` closes every page's.
- IPC values: JSON `null`, numbers, strings and booleans (bound as 0 / 1) as they are; a blob is
  `{"$blob": "<base64>"}` and an integer outside the JS safe range `{"$bigint": "<decimal>"}`, both ways.
- Confinement (the page gets general SQL): `name` is `lutrel-profiles` or `lutrel-<lowercase uuid>`, never a
  path; only files in the databases directory are opened or deleted (the open refuses symlinks, no URI file names).
  An authorizer denies `ATTACH` / `DETACH` and the attach limit is 0 (that also stops `VACUUM INTO`), extension
  loading is off and `SQLITE_DBCONFIG_DEFENSIVE` on. The unit tests run on a temp directory.
- The web app uses them through `@repo/store` `createIpcDriver` (`packages/store/src/drivers/ipc.ts`), given
  `@tauri-apps/api` `invoke` by `openDesktopDatabase` (`apps/web/src/lib/desktop-shell.ts`); `useProfileStore` picks
  it when `isDesktopShell`, browsers keep sqlocal. The blob / bigint tags are pinned against `databases.rs` by
  `test/shell-config.test.mjs`.
- IPC cost (PB-134): one `db_query` per statement, no batching. Importing 1,000 records is one transaction of 3,002
  calls (3 statements per record plus `BEGIN` / `COMMIT`); reading them on unlock (profile, key material, vaults,
  `getAllLatest`) is 4 calls. Over the node:sqlite fake transport (JSON both ways and a `setTimeout(0)` per call, no
  real IPC; timed during a full `pnpm test` run) the 1,000-record import took 4.3-6.6 s against 0.3-0.4 s direct
  (about 1.4 ms per call, mostly the yield), the read 8-13 ms against 5-9 ms. Tauri's real per-call latency is
  unmeasured (needs the running app): an import costs about 3,002 times it. Batch the import's statements if too slow.

## Clipboard auto-clear

`src/clipboard.rs`: the page copies through the web clipboard API, but WebKit refuses its write while another app is
in front, so the auto-clear (Settings → Security, Clear clipboard) would leave the secret there. The desktop clipboard
(`desktopClipboard` in `apps/web/src/lib/clipboard.ts`) reads the pasteboard's change count right after each copy
(`clipboard_change_count`) and clears through the shell (`clipboard_clear(changeCount)`), which empties the general
pasteboard only while that count is unchanged, so another app's newer copy stays. No change count (the command failed):
the page's own `writeText("")` as on web. The lock and the quit flush take the same path; the sleep wipe stays
unconditional (above). The quick access panel's window goes right after its copy, so the shell times its clear
(`clipboard_clear_after`, Quick access). Manual check: set the clear to 15 seconds, copy a password, switch to another
app, wait 15 seconds, paste: nothing pastes; copy text in another app within the 15 seconds: it still pastes after them.

## Device name

`src/device_name.rs`: `device_name()` returns the Mac's computer name (`SCDynamicStoreCopyComputerName`, the name in
System Settings → General → About) or `null`. The page names the device `<computer name> (Lutrel Desktop)`
(`@repo/client` `deviceNameFromComputerName`, "Mac" without a name, the name shortened to fit the server's 64
characters) and sends it with every login, password or Touch ID device login (`desktopDeviceName` in
`apps/web/src/lib/desktop-shell.ts`, passed to `ClientProvider` by `App.tsx`), so two Macs differ in Settings →
Devices & activity. The window's focus drives react-query's `focusManager` (`installDesktopShell`): switching apps never
hides the page, so the device list refetches on the window's focus instead.

## Updates

`src/updates.rs` (`tauri-plugin-updater`): checks at startup and every 6 hours, installs a newer build only when its
signature matches the public key built into the app (and the signed version the announced one, `requireSignedVersion`),
then restarts: right away at startup, else at the next lock (a page load after the lock reload, or at once when the
window is hidden). Key handling, the manifest and the release job: `docs/ops/desktop-releases.md`.

- The feed and key come from the build env, never from `tauri.conf.json` (its `plugins.updater.pubkey` stays empty):
  `LUTREL_UPDATER_ENDPOINT` (HTTPS URL of `latest.json`) and `LUTREL_UPDATER_PUBKEY` (contents of the
  `cargo tauri signer generate` `.pub` file). Without both the app never checks; `build.rs` refuses only one.
- The private key is never in git: password manager and the GitHub secret `TAURI_SIGNING_PRIVATE_KEY`.
- The updater runs in Rust only: no capability grants its commands to the web content. `test/shell-config.test.mjs`
  pins the updater and the global shortcut (Quick access) as the only plugins, the updater's config, and the env
  names against `build.rs` and `release.yml`.
- The unit tests run a check against a local manifest server with a throwaway key pair: a newer signed build is
  installed into a temp `Lutrel.app`; a tampered, unsigned, other-key, unversioned or downgraded one is refused.

## Native messaging host

`src/bin/lutrel-native-host.rs` (logic in `src/native_messaging/`, the crate's lib, `src/lib.rs`): the browser
extension's channel to the app; framing, messages, registration, the caller check, the socket, pairing and unlock:
`docs/architecture/native-messaging.md`. It answers a ping and relays pairing and unlock to the running app.

- A second binary in the crate (`default-run` keeps `cargo tauri dev` on the app); `cargo tauri build` builds
  every bin and bundles it in `Contents/MacOS`. `register_native_host` in `src/main.rs` writes the Chrome and
  Firefox host manifests at every start, pointing at the host next to the running app.
- Firefox's id `lutrel@lutrel.com` is built in (pinned against the extension's manifest by
  `test/shell-config.test.mjs`); Chrome ids come from `LUTREL_CHROME_EXTENSION_IDS` at build time (`build.rs`
  refuses a malformed one). Without it no Chrome extension may connect and no Chrome manifest is written.
- The app's side (`src/native_pairing.rs`, logic in `native_messaging/app.rs` on `PairingSlot` / `OpenVault` /
  `PairingSheet` traits, so the unit tests never touch the keychain or a window): `setup` binds the socket and serves
  it on its own threads; the paired keys are one keychain item (account `native-messaging-pairings`); the vault counts
  as open while the session keychain holds its profile and the `SessionGate` is open. The sheet is
  `lutrel:native-pairing` / `lutrel:native-pairing-end` (`CustomEvent`s with a JSON `detail`, pinned by the
  config test) to `DesktopExtensionPairing`; the page calls `native_pairing_confirm(pairing, code)` (async: the
  shell compares the code, then runs its own Touch ID prompt, `touch_id::confirm_owner`) or `native_pairing_cancel`.
  Settings → Security lists and revokes (`native_pairings_list(profileId)`, `native_pairing_revoke(profileId, key)`).
- What a local process or another extension can do with the host and the socket, and the residual risks:
  `docs/security/threat-model-inputs.md`, Browser extension unlock through the desktop app.
- The host itself needs no capability: the web content never reaches it, and it runs outside the app's process.

## Window, tray and lock

- Tray: Open (shows and focuses the window) and Quit (exits). Clicking the Dock icon also shows a hidden window.
- Closing the window hides it to the tray and locks the vault; the screen lock (`com.apple.screenIsLocked`), fast
  user switching (`NSWorkspaceSessionDidResignActiveNotification`) and display sleep
  (`NSWorkspaceScreensDidSleepNotification`, with or without a screen lock) lock it in place (`src/os_lock.rs`, the
  event mapping unit tested). `lock_vault` in `src/main.rs` drops
  the keychain session (for a page that never runs the lock), then dispatches `lutrel:desktop-lock` in the page
  (`DESKTOP_LOCK_EVENT`, drift fails the config test), the web app runs its own lock (`VaultLock`, `useLockVault`:
  wipes the keys, ends the server session, clears a pending clipboard copy, drops the keychain session last, so nothing
  writes it back before the reload would restore it, reloads), so the window shows the unlock screen.
- Sleep (`NSWorkspaceWillSleepNotification`) does not wait for the page: a suspended page may run its lock only
  after wake. `wipe_before_sleep` drops the keychain session and reloads the webview at once, so the page holding
  the keys is gone before the Mac sleeps; the new page finds no session and shows the unlock screen. The page's
  own lock steps are skipped. The clipboard is cleared in Rust (`clipboard::clear_clipboard`, unconditionally: the
  page copies through the web clipboard API, so Rust cannot tell a Lutrel copy from another app's). The server session
  is not ended, by decision: sleep must stay instant and offline-safe, and the session expires on its own (threat
  model, Desktop login bundle). Manual check (smoke test, PB-173): copy a password in the app (or any text in another
  app), sleep the Mac from the Apple menu, wake it, paste into a text field: nothing pastes. A unit test runs the real
  `NSPasteboard::clearContents` on a private pasteboard. The keychain clear is atomic against the old page:
  `wipe_and_close` closes a `SessionGate` that makes `session_store` refuse (a late `persistSession` after a 401) until
  the reloaded page has loaded: only a load that started after the close opens it (one already in flight does not). A
  reload that fails is retried once, then the page's own lock runs (its reload opens the gate); with no main window the
  gate opens at once; if even the lock script fails it stays closed (fail-safe). `lock_vault` and the other OS-lock
  paths (close to tray, screen lock, fast user switching, display sleep) need no gate: the page is alive and runs its
  lock, whose last step clears the keychain after the keys are wiped, so a store in between is cleared by it.
- Quit (tray or Cmd+Q, `RunEvent::ExitRequested`) does not exit at once: `request_quit` dispatches
  `lutrel:desktop-quit` (`DESKTOP_QUIT_EVENT`, drift fails the config test). The web app (`useDesktopQuit`, mounted in
  `VaultLock`, locked or not) runs `flushClipboardClear` (clears a copied secret only while the clipboard still holds
  it) and calls `app_quit`; the shell exits by itself after 2 s if the page never answers. The keys in memory go
  with the process, but the keychain session stays (the next start opens unlocked).

## Quick access

`src/quick_access.rs` (logic on a `QuickShell` trait, so the unit tests never open a window),
`apps/web/src/app/QuickAccessApp.tsx` and `apps/web/src/features/quick-access`: Cmd+Shift+L
(`tauri-plugin-global-shortcut`, registered in `setup`, fixed; another app holding it only logs) opens a search panel
over any app, Spotlight-like; the shortcut again closes it.

- Its own window, `quick-access` in `tauri.conf.json` (`create: false`): transparent, borderless, on top, on every
  Space, with the window's blur behind it (`windowEffects`: Liquid Glass, `popover` before macOS 26), centred near
  the top of the screen the pointer is on (`panel_position`). Rounded corners (PB-186): the blur's `radius` (22) is
  the page's `rounded-2xl` (`QuickAccess.tsx`; `--radius` + 8px in `ui-shared` `theme.css`, the config test
  derives it from there), and no window shadow (`shadow: false`): macOS shadows a transparent window by its
  rectangle, a dark fringe around the transparent corners. The shell builds it on the shortcut and destroys it on
  close, so every open is a fresh page and the keys it holds go with its window. The main window is never shown,
  resized, covered or reordered.
- Shown once drawn (PB-185): built hidden, the panel shows only when its page calls `quick_access_ready` (the unlock
  rendered, or the search with its logins loaded; `QuickAccess.tsx`), so it never flashes blank, opaque or with an
  empty list. A page that never calls it (a crash) shows after 1 s (`READY_TIMEOUT`; a timer per window, so an
  old one never shows the next). `main.tsx` makes the page transparent before React renders.
- Non-activating (PB-184): activating Lutrel for the panel (tao's `set_focus`) makes macOS show and raise the main
  window too, so `src/quick_access/panel.rs` turns tao's window, built hidden, into an `NSPanel` subclass
  (`object_setClass`, only when the panel class adds nothing to `NSWindow`'s layout, where tao's ivars follow, and
  the window's class is tao's or the KVO subclass AppKit makes of it once it observes the window; else it logs
  and opens the activating way) with `NSWindowStyleMaskNonactivatingPanel`, key but never main,
  not hidden on deactivation (a Touch ID prompt), and `canHide` off: shown while Lutrel is hidden (Cmd+H), a
  window that can hide unhides the app and the main window with it. Built with `focus: false`: wry activates the
  app when it builds a focused webview, so the shell makes the webview first responder itself once the panel
  shows (`focus_webview`). Shown with `makeKeyAndOrderFront` only; before `destroy` it is ordered out and gets
  tao's class back, so tao's dealloc runs.
- Transparency: `macOSPrivateApi` (and tauri's `macos-private-api` feature; since Tauri 2.12.1 the private
  `drawsBackground` key is used either way). Private API: such a build is for direct, notarized distribution only,
  never the Mac App Store (App Review refuses it).
- The page: the same bundle; `main.tsx` renders `QuickAccessApp` when the window's label is `quick-access`
  (`isQuickAccessWindow`). Its own providers, `StoreProvider syncEnabled={false}` (the main window syncs; two pages
  would push the same outbox twice), no routes. Its own database connections (`databases.rs`, per webview label).
- Keys: the main window's page hands the login bundle (account key + server session) to the shell, as for a
  restart (Session in the keychain); the panel restores the vault from it (`SessionRestore`, `session_load`) and
  wipes nothing it doesn't hold: no second copy is kept in Rust. The keychain item exists only while the vault is
  unlocked. The shell's locks (screen lock, fast user switching, display sleep, sleep, closing the main window) and
  quit close the panel first (`close_quick_access`); the main page's own lock (idle lock, Lock) and its sign-out close
  it with their `session_clear`, which from the main window destroys the panel before it drops the item (`clear_from`
  in `src/session_keychain.rs`): the lock's last step, after the main page's keys are wiped. Capability
  `capabilities/quick-access.json`: the session, secret key read, Touch ID unlock / remove, its databases (no delete),
  device name, `quick_access_ready`, `quick_access_close`, `open_url`, `clipboard_clear_after`; no secret key write or
  delete, enrolment, pairing or quit.
- Locked (no keychain session): the panel shows `QuickUnlock` (Touch ID, or the password; no recovery or vault
  switch), then the search. Its unlock stores the session; `session_store` from the panel sends the main window
  `lutrel:desktop-session-stored` (`DESKTOP_SESSION_STORED_EVENT`, pinned by the config test), and a locked or offline
  main page reloads and restores it (`VaultLock`), so the main window's auto-lock runs for it.
- Results: logins only, title and username, never a secret. Enter copies the password, Cmd+U the username, Cmd+T the
  one-time code (computed for the selected login beforehand, so the copy stays in the key press for WebKit's user
  activation), Cmd+O opens the first http(s) website: `open_url` refuses any other URL and runs `/usr/bin/open`.
  The webview has no new-window handler, so `installBlankLinkHandler` (`apps/web/src/lib/desktop-shell.ts`) sends a
  click on an http(s) `target="_blank"` link, or a middle-click on any http(s) link, to `open_url` instead of
  navigating.
- Copies: `useHandOffCopySecret` (`apps/web/src/lib/clipboard.ts`): the page writes, then
  `clipboard_clear_after(seconds)` (the Clear clipboard setting) has the shell clear it later, unless something newer
  was copied (`PendingClear` in `src/clipboard.rs`; each schedule gets a new generation, so an old timer never
  clears a later copy); a lock or quit runs it at once. Tray Open and the Dock close the panel but keep its timer.
- Closing: Esc, a finished action or focus loss call `quick_access_close`. Focus loss is `WindowEvent::Focused(false)`
  sent to the page as `lutrel:quick-access-blur` (`QUICK_ACCESS_BLUR_EVENT`), only once the panel is shown (a hidden
  one's focus events come from its creation), which the page ignores while an unlock runs (the Touch ID prompt takes
  the focus). The app in front stays the active app while the panel is open, so the
  paste lands there; only when something activated Lutrel meanwhile does the shell activate that app again
  (`NSWorkspace.frontmostApplication` at the shortcut press); not when that was Lutrel, and not when a click in
  another app already took it. Tray Open and the Dock close it first. `destroy` is
  asynchronous: a shortcut press before the old window's Destroyed event opens the next panel after it, never the
  dying window (`QuickAccess`'s `Closing` state); a lock meanwhile cancels that. `Closing` is written before the
  window is destroyed (PB-187), so a Destroyed event that runs during the destroy still ends it.
- Manual check (needs the running app): with another app in front, press Cmd+Shift+L: the panel floats over it, the
  main window stays where it was; type, Enter: the panel goes and the password pastes into that app. With the vault
  locked: the panel asks for Touch ID, then searches, and the main window shows the vault unlocked. Main window
  hidden to the tray, and Lutrel hidden with Cmd+H: the shortcut shows only the panel; Esc, a copy and a click in
  another app each close it and the main window stays hidden. Main window visible behind another app: opening and
  closing the panel never brings it forward or makes it flicker. Open it several times in a row, locked and
  unlocked: it appears once, fully drawn, without a flash, as fast as before. In light and in dark appearance, over a
  light and over a dark background: the rounded corners show what is behind the panel, no dark edge, and the blur
  still shows through.
