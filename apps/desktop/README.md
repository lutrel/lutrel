# Lutrel desktop

The macOS app: a Tauri 2 shell around the bundled `apps/web` build, with a tray icon. How it works inside
(capabilities, keychain, Touch ID, databases, updates): `CLAUDE.md`. Releases and signing:
`docs/ops/desktop-releases.md`.

## Setup

1. Rust and the Tauri CLI, once: `cargo install tauri-cli --version "^2" --locked`.
2. `pnpm install` at the repo root.
3. `cp apps/desktop/.env.example apps/desktop/.env` and fill in what you need (below). `.env` is git-ignored and
   only `dev` loads it.
4. `pnpm --filter desktop dev`: builds `apps/web`, then opens the app. A change to the Rust code rebuilds and
   restarts it; a change to the web code needs a restart.

`pnpm --filter desktop build` makes `src-tauri/target/release/bundle/macos/Lutrel.app` (unsigned without the Apple
env, see the release doc). `pnpm --filter desktop test` runs the config checks; `cargo test` in `src-tauri` the
Rust tests (needs `apps/web/dist`).

## Account sync in dev

Set `VITE_SERVER_URL` to the server's tRPC URL, e.g. `http://localhost:3000/trpc` with `pnpm --filter server dev`
running. Without it the app has local vaults only. The URL's origin is compiled into the app's CSP, so changing it
needs a restart of `dev`.

## Touch ID in dev

macOS keeps the Touch ID secret in the data protection keychain, which it opens only to a signed app bundle whose
embedded provisioning profile allows the app's identifier. `cargo tauri dev` runs a bare binary, so without the
setup below the dev app is password only (the unlock offers no Touch ID).

With `LUTREL_PROVISIONING_PROFILE`, `APPLE_TEAM_ID` and `APPLE_SIGNING_IDENTITY` set, each dev build is copied
into `src-tauri/target/debug/Lutrel Dev.app` with the profile, signed and started from there
(`scripts/dev-bundle-run.sh`). `.env.example` says where to get each value. Two kinds of profile work:

| Profile | Certificate | Note |
| --- | --- | --- |
| Developer ID (the release's) | Developer ID Application | any Mac |
| macOS App Development | Apple Development | only Macs whose Provisioning UDID it lists |

The first start asks for access to the signing key in your keychain: allow it ("Always Allow" stops the prompt on
every rebuild). If enrolling still fails, check the bundle:
`codesign -d --entitlements - "apps/desktop/src-tauri/target/debug/Lutrel Dev.app"` should list
`<TEAMID>.com.lutrel.pass.desktop` as application identifier and keychain group.
