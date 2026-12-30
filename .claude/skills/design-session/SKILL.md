---
name: design-session
description: >-
  Live design session on the Lutrel web app. Sets up a design/<id> branch, the web app, API and Storybook,
  and agent-browser logged in to the dev account, then iterates on the user's design prompts.
disable-model-invocation: true
argument-hint: <id>
---

# Design session

The user steers the design by prompting and watches every change live in their own browser (Vite HMR). You edit the
code and check each change in your own headless agent-browser session. Scripts do the repeated work:
`S=.claude/skills/design-session/scripts` (from the repo root). Run them unsandboxed: the sandbox can't reach
localhost or the agent-browser daemon. Session files are in `.design-session/<id>/` (excluded from git):
`notes.md` and `shots/`.

## Setup

1. `$S/start.sh <id>` switches to `design/<id>` (created from `main`) and prints the status. Without `<id>`,
   ask for one; to resume, use the id in `.design-session/current`. If it refuses because of a dirty tree, show the
   user the listed files and ask whether to commit, stash or carry them over.
2. If it reports missing services: with `REX_BLOCK` set (a Rex terminal), run `$S/rex-tab.sh open`. It runs `serve.sh`
   in a "Lutrel dev" tab with a pane per log, or reuses the one the user or another
   session opened. Otherwise run `$S/serve.sh` as a
   long-running background command (in Claude Code: `await $\`$S/serve.sh\`.timeout(5000)`). `serve.sh` starts only
   what is down, with the API's rate limit off (see the script). Then `$S/status.sh --wait`. Done when web, api and
   storybook show `up`.
3. `$S/app.sh login` prints `"app"`.
4. Tell the user: app http://localhost:5173 (dev account: `ACCOUNT` in
   `.claude/skills/lutrel-session/scripts/session.js`), Storybook http://localhost:6006. To watch your browser,
   they can run `agent-browser dashboard start` and open http://localhost:4848.

## The loop

For each prompt: make the change, verify it, then report in one or two lines with the screenshot path if you took one.

Verify with the lightest check that answers the question:

1. **Numbers**: `$S/css.sh '<selector>' [property …]` gives the box and computed styles. Use it for spacing,
   size, color, radius and font.
2. **Structure**: `agent-browser --session lutrel-design snapshot -i -c -s '<selector>'`.
3. **Look**: `$S/shot.sh <name> [--phone|--desktop] [--el '<selector>']`, then Read the printed path. Take a
   screenshot only for visual judgment (hierarchy, balance, feel), clipped to the element that changed. If the layout
   changed, take both `--phone` and `--desktop`.

After each change the user accepts, add one line to `notes.md`: what changed and why. The commit message and the
hand-off are built from these lines.

The design rules (tokens, accent vs meaning colors, `dvh`, 48px phone buttons, sheets) are in `apps/web/CLAUDE.md`
and `packages/ui-shared`. Follow them, and say so when a prompt would break one.

## App control

| script | does |
| --- | --- |
| `app.sh login [account\|local]` | unlocked app with the dev account (default) or a local test vault, from any state |
| `app.sh logout` / `app.sh lock` | Sign out / Lock vault; prints `unlock` |
| `app.sh go <path>` | client-side navigation (`/settings`, `/record/<id>`, `/?new=&type=login`) |
| `app.sh state` / `app.sh seed` / `app.sh js '<expr>'` | where the app is / demo records in an empty local vault / any expression (`p` = `window.lutrel`) |
| `reset.sh [--browser]` | fresh browser storage, the dev DB re-seeded (skipped with `--browser`), logged in again |
| `look.sh dark\|light`, `look.sh accent <preset>` | theme and accent without a reload |
| `shot.sh <name> --story <story-id> [--size WxH]` | one Storybook story, in its own browser session |
| `status.sh` | branch, services and the browser's URL |

A reload or `agent-browser open` locks the vault (keys live in memory), and so do edits that make Vite do a full
reload (`main.tsx`, providers, `session.js`). If `app.sh state` prints `unlock`, run `app.sh login`.
Navigate with `app.sh go`. Story ids: `curl -s localhost:6006/index.json`.

## Extension

For a session on the extension's popup, use the lutrel-session skill's `scripts/ext.sh` (its § 5) as your own
browser, with these changes:

- Run `$S/rex-tab.sh open --ext` (Rex) or `$S/serve.sh --ext` instead. `serve.sh` then also runs `dev:browser` (log in
  `.design-session/extension.log`): the extension in the user's Chrome through web-ext, reloaded after each build.
  That is the browser the user watches; it also builds `dist/dev/chrome` for yours.
- After each build (`chrome: built` in the log), `ext.sh refresh` or `ext.sh restart` before you check.
- `css.sh --ext …` and `shot.sh --ext <name> --el body` measure and shoot the popup instead of the web app.

## Variants

When the user wants to compare options for a component, put them side by side in a scratch story,
`packages/ui/src/design/<id>.stories.tsx` (one story per variant plus an `All` story with them in a row), and
shoot `All`. For a whole screen, add a temporary `?variant=` switch in the screen, keep it until the user picks
one, then remove it. Delete scratch stories and switches before the branch is merged. If the user wants a separate
canvas, use the Doop or Figma MCP when it is connected.

## End

When the user ends the session: summarize `notes.md` for them, commit only if they ask (Conventional Commits),
stop the `serve.sh` task if you started one (leave the Rex tab: other sessions share it; `$S/rex-tab.sh close` only when
the user asks), and run
`agent-browser --session lutrel-design close`,
`agent-browser --session lutrel-design-sb close` and `.claude/skills/lutrel-session/scripts/ext.sh close`.
