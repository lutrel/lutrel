# Extension architecture

Map of `apps/extension`: what each folder holds and where to look for a given task. Behaviour and security rules are
in `CLAUDE.md` (same folder); this file is the orientation.

## Big picture

One Manifest V3 codebase for Chrome and Firefox. The extension is a standalone client (own sign-in, vault copy, sync)
on `@repo/client`, `@repo/store` and `@repo/crypto`. Its parts are separate JS contexts that talk by messages:

```
 web page ── content script ──(token only)──▶ background ◀── popup (React)
              │  ▲  iframes: menu/, save/        │
              │  └── fill messages               ▼
              └──────────────────────────  host (the vault)
                                           Chrome: offscreen document
                                           Firefox: the event page itself
```

- **background**: the only coordinator. Short-lived, no vault. Lock timer, `storage.session`, alarms, routes requests.
- **host**: the vault (SQLite, keys, sync, decrypted records). Needs a DOM and workers, hence offscreen on Chrome.
- **popup / menu / save**: UI pages. They never see the vault, only what the background passes on.
- **content script**: runs in web pages, detects login fields, fills. Gets tokens, never vault data.

## Folder layout

```
apps/extension/
  CLAUDE.md          rules and behaviour (build, unlock, fill, save, MV3 limits)
  architecture.md    this file
  package.json       scripts: build, dev:browser, test, e2e, lint, typecheck
  vitest.config.ts, playwright.config.ts, tsconfig.json, .oxlintrc.json
  scripts/           build tooling (not shipped)
  e2e/               Playwright suite against the built Chrome extension (CLAUDE.md, E2E tests)
  src/               the extension itself
  dist/              build output (git-ignored): dist/<browser>/ and lutrel-<browser>.zip
  .dev-profile/      persistent browser profile for dev:browser (git-ignored)
```

### `scripts/` (build tooling)

| File | Role |
| --- | --- |
| `build.ts` | `pnpm build`: per browser, writes `dist/<browser>/` and the zip |
| `bundle.ts` | Two Vite builds: pages (ES modules) and content script (single IIFE); Chrome service-worker checks |
| `manifest.ts` | Generates the manifest (`createManifest`); entry paths in `ENTRY`, CSP, permissions |
| `dev.ts`, `watch.ts` | `dev:browser`: build into `dist/dev/`, open via web-ext, rebuild and reload on change |
| `zip.ts`, `read-zip.ts` | Reproducible dependency-free zip writer and its test reader |
| `fixtures/src/` | Tiny fake entries the bundle test builds, to check every manifest path lands in the zip |
| `*.test.ts` | Tests for the above |

### `src/` (one folder per JS context)

| Folder | Runs in | What it does |
| --- | --- | --- |
| `background/` | Chrome service worker / Firefox event page | `index.ts` (Chrome entry), `event-page.ts` (Firefox entry), `controller.ts` (`createBackground`: request handling, one at a time, auto-lock, pending login, clipboard clear), `runtime.ts` (browser API wrapper), `frames.ts` (frame/sender checks, menu tokens), `desktop.ts` (desktop app pairing and unlock over native messaging), `pairing-store.ts` (its key, IndexedDB) |
| `host/` | Offscreen doc (Chrome) / event page (Firefox) | `VaultHost.tsx` (headless providers), `start-host.tsx`, `host-api.ts` (request handler: sign in, unlock, logins, credentials, TOTP), `logins.ts` (list/match), `save-login.ts` (save/update offer), `biometric.ts`, `clipboard.ts`, `first-sync.ts`, `unlocked-report.ts` |
| `offscreen/` | Chrome only | HTML + `main.ts` that start the host |
| `popup/` | Toolbar popup | React UI: `Popup.tsx` (shell), `UnlockView`, `LoginsView`, `PendingLogin`, `GeneratorView`, `AppearanceView`, `BiometricView`, `DesktopView` (desktop app unlock and pairing); `vault-client.ts` (`askBackground`), `clipboard.ts`, `biometric.ts`, `page.ts` (tab/permissions) |
| `menu/` | Iframe in web pages | Inline login menu under a login field (`Menu.tsx`) |
| `save/` | Iframe in the top page | "Save/update login" prompt (`SavePrompt.tsx`) |
| `content/` | Every http(s) frame | `index.ts` (entry), `fields.ts` (login field detection), `inline-menu.ts` (menu iframe + placement), `capture.ts` (submitted logins), `save-prompt.ts`, `fill.ts` (fill login/TOTP), `frame.ts` (iframe styling, shown-and-unobscured check) |
| `shared/` | All contexts | `protocol.ts` (every message type and guard such as `isExtensionPage`, `isPopupRequest`), `entry.ts` (entry paths), `save-offer.ts`, `LoginChoice.tsx` (the login picker of the prompt and the popup), `preferences.ts` (device prefs in localStorage), `visible-click.ts` (click gate of the menu and the prompt) |

Tests sit next to the code as `*.test.ts(x)`.

## Where to find what

| I want to… | Look at |
| --- | --- |
| Add or change a message between contexts | `shared/protocol.ts`, then the receiving side (`background/controller.ts`, `host/host-api.ts`) |
| Change what the vault answers (logins, TOTP, credentials) | `host/host-api.ts`, `host/logins.ts` |
| Change unlock, lock, auto-lock | `background/controller.ts`, `host/VaultHost.tsx` |
| Change Touch ID unlock | `popup/biometric.ts`, `popup/BiometricView.tsx`, `host/biometric.ts` |
| Change the desktop app unlock | `background/desktop.ts`, `popup/DesktopView.tsx`, `@repo/crypto` `native-pairing.ts` |
| Change the popup UI | `popup/*View.tsx`, styled with `@repo/ui` |
| Change which fields get the inline menu | `content/fields.ts`, `content/inline-menu.ts`, `menu/Menu.tsx` |
| Change how a page is filled | `content/fill.ts` |
| Change save/update prompt logic | `content/capture.ts`, `host/save-login.ts`, `background/controller.ts` (pending login), `save/SavePrompt.tsx` |
| Change the manifest, permissions or CSP | `scripts/manifest.ts` |
| Change the build or dev loop | `scripts/bundle.ts`, `scripts/build.ts`, `scripts/dev.ts` |
| Chrome vs Firefox differences | `background/index.ts` vs `event-page.ts`, `needsOffscreen` in `scripts/manifest.ts` |

## Trust boundaries (short)

- The content script runs in hostile pages: it sends field reports and captured logins, receives fill commands, and gets
  no vault data. The background reads the frame from the browser-reported sender, never from the message.
- Passwords leave the host only for one chosen login, for a copy or a fill, never in a list.
- The unlocked state (profile id, login bundle) lives only in `chrome.storage.session`.
- The popup's request types are allow-listed (`isPopupRequest`); `restore` comes from the background alone.

## Related docs

- `apps/extension/CLAUDE.md`: full behaviour and rules
- `docs/architecture/auth.md`: auth, sessions, biometric unlock
- `docs/architecture/local-vaults.md`, `records.md`, `vaults-and-sync.md`: the vault and sync the host reuses
