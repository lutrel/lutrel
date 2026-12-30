---
name: deploy-checks
description: >-
  Run the checks CI keeps for releases (the macOS desktop build, cargo fmt and cargo test, the web and
  extension E2E suites, optionally Stryker mutation) locally with pnpm check:deploy. Use when the human
  asks for the deploy checks, the release checks or the E2E / desktop checks, and before tagging a release.
---

# Deploy checks

CI runs the `desktop` job and both E2E suites only for a `v*` tag or a manual `workflow_dispatch`, not on PRs
(`docs/testing.md`, CI gating). This skill runs them on the machine instead.

## Run

From the repo root:

```bash
pnpm check:deploy             # desktop build, cargo fmt --check, cargo test, web E2E, extension E2E
pnpm check:deploy --mutation  # the same, then stryker:crypto, stryker:store, stryker:server-auth, stryker:client
pnpm check:deploy --dry-run   # prints the plan, runs nothing
```

With `REX_BLOCK` set (a Rex terminal), run it in a tab of its own: the human can watch it, and it keeps going when your
session ends.

```bash
rex run -s "$REX_BLOCK" -c "$PWD" --label "Deploy checks" --interactive --keep-open --focus=false --json -- pnpm check:deploy
rex wait <block id> --json                                     # block id: .block_ids[0] of the line above
rex capture -b <block id> --trim --unwrap | tail -n 40         # the summary
```

`rex wait` prints `{"exit_code":…}` when the checks end; no such line means the wait itself stopped, so wait again
rather than start a second run. Wait in the background when you can. Leave the tab open for the human.

It runs every check one after another, also after a failure, prints `pass` / `FAIL` per check at the end and
exits non-zero when one failed. Report that summary to the human; for a failure, the output above it names the
cause. The full run takes a while (each E2E suite builds and boots its stack); `--mutation` adds hours
(server-auth alone is about 2.5 h on a cold incremental cache).

## What each check needs

| Check | Needs |
| --- | --- |
| `desktop build`, `cargo fmt`, `cargo test` | macOS with Rust and tauri-cli (`cargo install tauri-cli --version "^2" --locked`); `cargo test` needs the `apps/web/dist` the build leaves |
| `web e2e`, `extension e2e` | Docker running: their `globalSetup` boots `docker-compose.test.yml`; the Playwright browsers (`pnpm --filter web e2e:install`: Chromium and WebKit; the extension uses Chromium) |
| `stryker:*` | Docker for `server-auth` and `client` (testcontainers Postgres + Redis) |

A missing tool fails its check, not the whole run: say which one is missing instead of retrying.
