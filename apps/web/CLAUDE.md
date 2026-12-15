# apps/web

Web-specific guidance. Cross-cutting rules are in the root `AGENTS.md`; feature flows in `docs/architecture/`.

## Web app structure (`apps/web/src`)

```
app/         Composition root: App.tsx, routes.tsx (top Switch), route-paths.ts, ErrorFallback, NotFound
features/    auth/ · records/ (with records/login/, records/versions/) · password-generation/ · pass-monitor/ · settings/ · vaults/ · import/ · demo/
components/  App-wide, feature-agnostic components only
hooks/ lib/ test/ types/
```

Rules:

- **Feature folders are flat.** Files sit directly in the feature. Nest only for a
  sub-domain (`records/login/` = the login record type, `records/versions/` = version
  history), **never** by file kind — no `components/`, `hooks/`, `pages/`, `forms/`,
  or `providers/` inside a feature.
- **Sub-domain vs. top-level feature: dependency direction decides, not file count.**
  A sub-domain stays *inside* its parent when it can't stand alone — no top-level route
  of its own, or it needs the parent's internals. Lifting it out would make the parent's
  `routes.tsx` import it while it imports back through the parent barrel: a cycle. It
  graduates to a top-level feature only once nothing in it imports the parent.
- **Sub-domain folders have no `index.ts`.** Import them by path (`./versions/VersionsSheet`).
  A barrel inside a feature hides the dependency graph and invites cycles.
- **Sub-domain files may climb exactly one level** (`../use-route-sheet`,
  `../login/TotpField`) to reach their parent feature; two or more is banned by
  `no-restricted-imports` — use `@/` for anything further.
- **Screens live in their feature** (`features/auth/LoginPage.tsx`). There is no
  top-level `pages/`. Only app-shell screens (`NotFound`, `ErrorFallback`) live in `app/`.
- **Every route string is in `app/route-paths.ts`** (`authPaths`, `recordPaths`).
  Never hardcode a path in a component.
- **Cross-feature imports go through the barrel**: `@/features/password-generation`,
  never `@/features/password-generation/PasswordField`. Enforced by
  `no-restricted-imports` in `apps/web/.oxlintrc.json`.
- **Inside a feature, use relative `./` imports.** Importing your own feature via `@/features/...`
  creates a cycle through the barrel.
- **One alias: `@/` → `src/`.** (`@pages`, `@components`, `@features`, `@utils` were removed.)
  Declared once in `alias.ts` (used by `vite.config.ts` and `vitest.config.ts`); `tsconfig.app.json` `paths` mirrors
  it, and a drifted entry fails `pnpm typecheck`.
- Web `features/records/` matches mobile's `features/records/` naming.
- **Phone pages are real routes that scroll the document**, never drawers. The push/pop slide is
  `app/page-transitions.ts` (View Transitions, driven by the router's location hook; a slide that doesn't play, skipped
  by the next navigation, rejects only `ready`, which is ignored; a failing update is reported once, by `finished`). The
  module is the router's location source (`usePageLocation` / `usePageSearch`) and publishes a route change only inside
  the transition's update callback, so the browser can snapshot the old page first (CSS in
  `@repo/ui/styles/globals.css`, keyed off `html[data-nav]`). The direction comes from the depth table, never from how
  the navigation happened (links, redirects, Back and the browser's back slide alike). `usePageBack` steps back through
  history to the nearest shallower page, skipping same-depth entries (a closed sheet: `/record/a/edit` → `/record/a`
  leaves `/record/a` twice), so Back and the browser's back agree. A new page gets an entry in `pageDepths`
  (`app/route-paths.ts`) and its back button uses `usePageBack(fallback)`. Import phone pages eagerly — a page that
  suspends mid-transition slides in blank.
- **Record list layout** (`features/records/RecordLayout.tsx`). Desktop: no header bar, three columns. The sidebar sits
  on the ground (`ShellPanel surface="ground"`): `SidebarHeader` (`VaultSwitcher`, collapse toggle, New record),
  `CategorySidebar` (collapsible to icons, `useSidebarCollapsed`; neutral selection, the accent marks the list's),
  `SidebarTagsRow` (tag count or "N on"; opens the search in tag mode, `searchTags`), `SidebarFooter` (Pass Monitor,
  Account & sync, Settings, `SyncStatusCard`), Lock vault. `RecordList` is the only raised panel (`RecordSearch` +
  heading + `RecordSortMenu`, then `ActiveFilterChips variant="desktop"`: neutral chips + Clear all in a `ChipLane`;
  `SearchPanel` while searching); the record sits on the ground, one column (`RecordDetail`: the form at rest,
  `@repo/client` `recordDetailLayout` builds it from `RECORD_FORM_FIELDS` / `RECORD_FORM_LAYOUT`: the same sections in
  the same order, fields paired where the form pairs them (`DetailFieldRow`), empty ones left out, then websites, extra
  fields (two per row), note, Version history; a secure note starts with its note. Machine values mono, card number
  masked to first / last 4 + network, expiry chip (`cardExpiryStatus`), identity address as one block (Copy address),
  SSH key Type · Fingerprint, private key blurred (`DetailCodeBlock concealable`, nothing of it in the DOM until shown)
  + download, API secret keeps its prefix (`apiSecretPrefix`), Wi-Fi QR full screen only while the page is in view;
  previous secrets fold into one row, `PreviousSecretsRow`). Collapsed, the sidebar is a rail of icons
  (`SidebarItem collapsed`: label and tally in a tooltip, only `primary` / `warning` counts as a corner badge / dot),
  the expand toggle moving to its foot above Lock. Phone: `MobileVault`: bar with the vault pill and `AccountButton`
  (`AccountSheet`: the same pages, sync card, Lock), the list's large title over `ActiveFilterChips` (a `ChipLane` from
  `@repo/ui`: one scrolling row, edges fade where chips are cut off, Clear all pinned from two filters on), and a bottom
  dock (`FilterButton` → `FilterSheet`, its Show N button pinned to the drawer bottom; search, sort, new). The dock's
  search pill opens `MobileSearchOverlay` (`MobileSearch.tsx`): a full-screen layer portaled to `<body>` (no z-index, so
  sheets opened from it cover it), always mounted so the tap can `focus()` it (iOS raises the keyboard only then), the
  page behind `inert`; `useViewportLayer` pins it to the visual viewport (iOS pans that under the keyboard) and drops
  drags that scroll nothing in it, which would scroll the list behind. Its open state is a history entry over the list
  (`mobileSearch` in `history.state`): Back closes it, Back from a record opened in it reopens it with the field focused
  (the record's Back tap holds the keyboard, `@repo/ui` `holdKeyboard` / `handOffKeyboard`). Cancel / Back restores the
  filters it opened with. Empty, it lists recent searches (tap reruns text + tags) and recently opened. Kept simple for
  a phone keyboard: records only (no tag rows, no tag pill bar), no `#` tag mode (the overlay sets the provider's
  `tagSearch` off while mounted; tags still match as part of a record). Taps in it prevent `pointerdown` so they never
  blur the field, and a tap that blurred it anyway (iOS) focuses it again. Tags picked in `FilterSheet` show in the
  scope row as `#tag` chips like desktop (`SearchScope`), never in the field; `SearchScope lane` puts them in a
  `ChipLane` under "Searching in" + the count; filtered (a vault counts too), Search all
  (`SearchAllButton shortcut={false}`) is pinned at its end runs past them for the query, the filters staying picked
  (no Clear all in the search: the list's chips have it); with nothing typed their records list under "Tagged #a".
  Dragging the results drops the keyboard (`@repo/ui` `useBlurOnDrag`; a tap's jitter doesn't). In landscape (layout
  under 500px high) the scope row (unless filtered) gives way to the results. `search-history.ts` holds the history
  helpers and, in memory, the results' scroll for Back from a record (`@repo/ui` `restoreScroll`, shared with
  `page-transitions`); `searchReturnState` keeps the `fromSearch` marker on entries that replace a record (move) or are
  pushed over the search (create), so Back from them still raises the keyboard.
- **Record form** (`features/records/RecordForm.tsx`): one form for every type, create and edit. `@repo/client`
  `RECORD_FORM_FIELDS` lists each type's inputs (login included; title, tags, note, websites, extra fields are common)
  and `RECORD_FORM_LAYOUT` places the common parts (`noteFirst`, `websites`, `actions`); `RecordFormField` maps a
  spec's `kind` to a boxed control (`ControlledBoxedInput` & co., `@repo/ui/components/form`). `width` pairs fields on
  wide screens, `phoneShare` keeps a row on phones (`phoneRows`). Websites and extra fields reorder by a row's handle
  (drag or ↑ / ↓, `SortableList`). Both sheets wrap it in `RecordFormSheet` (desktop: avatar + "Edit login" header,
  Delete / Back left, Cancel + submit right; phone: `SheetFormBar`, the record header and Delete in the content). The
  create sheet's Vault picker is a form field (`vaultField`); an edit moves with "Move to vault…" instead. Both sheets
  (and `VersionsSheet`) sit outside the phone / desktop page branch (`routes.tsx`) and hold the form's state
  (`useRecordForm`) above `ResponsiveSheet`'s Drawer / Dialog swap, so crossing 640px keeps the input.
  `useDiscardGuard` asks "Discard changes?" (`@repo/ui` `DiscardChangesDialog`) before a changed form closes or is
  dropped (the create sheet's Back to Type), by any way; on Back it holds the sheet open, and Keep editing takes the
  Back back (`page-transitions` `undoNavigation` of the navigation that closed it, `latestNavigation` at hold time;
  after a later one, the sheet's full URL, no new entry).
- **Settings** (`features/settings`): desktop, a full-screen overlay (`SettingsLayout`: header with "Settings", the
  search field, Esc / close; `SettingsNav` with the ACCOUNT / VAULT / APP groups of `SETTINGS_GROUPS`, counts and the
  sync dot from `useSectionDetails`, Lock now / Sign out at its foot). Esc and close go to the screen settings was
  opened from (never auth or an overlay), else the vault list; Esc (`OverlayHeader`) is left to a focused dialog, menu,
  listbox or field. Search (`SettingsSearch.tsx`, `settings-search.ts`): `SETTINGS_INDEX` lists the settings (label,
  synonyms, the row / group it lands on by their rendered labels: rename both together) beside the sections;
  `matchSettings` groups the matches by section (every query word begins a word of the label, a synonym or the section).
  The field is a combobox (↑ / ↓, Enter opens, Esc clears then closes, `/` focuses it); the results replace the page
  (desktop) or the list (phone: the query is in a history entry, so Back clears it and Back from a result brings them
  back). Opening one navigates, then `revealSetting` scrolls its row into view and highlights it briefly
  (`data-settings-row` / `data-settings-group` inside `data-settings-page`). Phone: `/settings` is `SettingsHome` (the
  same groups as drill-down rows with their values; its close steps back with `usePageBack`), each section a pushed page
  with "‹ Settings" back; pages are imported eagerly. Sections an account lacks are hidden (`useSettingsGroups`: Devices
  & activity is `linkedOnly`), Keyboard shortcuts is desktop only. Pass Monitor is not a section: it is its own overlay
  (`/pass-monitor`, `PassMonitorLayout`, same `OverlayHeader` / `BackToButton` / `CloseButton`; flow in
  `docs/architecture/records.md`). Both overlays close to `overlayReturnPath()` (`app/overlay-return.ts`,
  `OverlayReturnTracker`: the last pathname outside them and auth, a record's sheet routes collapsed to the record, no
  query).
- **Settings pages** compose the `features/settings` primitives (every section): `SettingsPage` (display title,
  description, optional action, `toolbar` under the title, `stickyHeader`: it stays while the content fades out under
  it; h1 on a phone, h2 under the overlay's "Settings" on desktop), `SettingsGroup` (uppercase label over one
  hairline-split card, footnote, `variant="danger"`, `list`: the card is a `<ul>` named by the label, rows in `<li>`s;
  `cardless`: the child is its own card, the import drop zone), `SettingsRow` (label + hint, `status` "· Off" after the
  label; `icon` + `iconTone` tile or `media` (a vault tile); `control`, `stackOnPhone` puts it full width under the
  text; or `href` / `onClick` for a whole-row drill-down named by its label). `SettingsRowButton` is that whole-row
  button on its own, so it can be a dialog trigger (`<ChangePasswordDialog><SettingsRowButton …/>`): phone rows open
  dialogs that way, desktop rows have a button. A phone row with several actions opens `SettingsActionsSheet` (vaults,
  tags); the chosen one runs once the sheet has closed. Controls in a row (`SettingsSwitch`, `SettingsSegmented`,
  `SettingsSelectTrigger`) take their name and description from the row. `SettingsChoiceRow`: one value from a few
  choices (Security's durations, sort order), a select on desktop, on a phone a drill-down row with the value opening
  the choices in a sheet. Keyboard shortcuts come from `lib/shortcuts.ts` (`SHORTCUTS`: binding, text, group): every
  `useShortcut` and `OverlayHeader`'s Esc read it, the `?` dialog lists what the screen registered, the settings page
  all of them. Status pills: `@repo/ui` `StatusPill`; status text / tile colors: `@repo/ui/lib/tone`.
- **Theme presets** (`@repo/ui-shared/presets.css`): Berry on `:root`, Violet / Cobalt / Pine / Ember / Graphite via
  `data-accent` on `<html>` (or any element, for a swatch; a `light` / `dark` class on it picks the mode, the nearest
  one wins). Picked in Settings → Appearance (`AccentPicker`, `ThemeProvider`'s `accent`, per device next to the theme,
  `ACCENT_STORAGE_KEY`; `applyStoredAccent` in `main.tsx` sets it before React renders). List: `@repo/ui-shared`
  `ACCENT_PRESETS`. Accent as text is `text-primary-text`, never `text-primary` (that's the fill: buttons, the TOTP
  ring). Meaning colors (strength, warnings, destructive) never take the accent. Auth screens and
  unlocked shells call `useFlatGround` (`@repo/ui/hooks/use-flat-ground`, `data-ground="flat"` on `<html>`), which
  gives the flat ground and turns `glass` / `glass-popover` solid without blur. Auth forms sit straight on it
  (`Card variant="plain"`). The logo (`BrandMark`) is the app icon, the same in every theme and accent.
- **Full-height phone layouts use `dvh`, never `100vh` / `min-h-screen`**: on iOS Safari `vh` is the large viewport
  (toolbar hidden), so a `min-h-screen` box makes every page scroll by the toolbar's height (`#root` in `index.html`
  too).
- **Phone buttons are 48px**: sheet actions (`ResponsiveSheet` `actions`) use `size="lg"` for text,
  `SheetIconAction` for icons, `SheetCloseAction` for the X (`@repo/ui/complex-components/ResponsiveSheet`);
  floating page-bar buttons use `size="icon-xl"` / `"lg"`. Bottom-dock FABs stay `fab` (56px). The bars'
  sticky-title math (`MobileVault` `--list-top`, `MobileListTitle`, `MobileRecordPage` h1) assumes 48px.

## Demo

`/demo` (`features/auth/DemoPage`) opens the device's demo vault or starts one, on every build; there is no demo
build or mode. `features/demo` holds what a demo profile shows in the app (`DemoVaultNotice`). Flow:
`docs/architecture/local-vaults.md`.

## E2E tests

Web E2E: **Playwright** (`pnpm --filter web e2e`, specs `apps/web/e2e/*.e2e.ts`). Global setup builds and starts
`docker-compose.test.yml` (web + server + migrate + Postgres + Redis + Mailpit, hardened like prod, fresh OPAQUE
secrets; mailed codes are read from the Mailpit API, `verifyEmail`) and tears it down after; `E2E_KEEP_STACK=1` leaves
it running. Web keys live in memory, so after an unlock navigate by clicking, never `page.goto` (it reloads → locked). A
second / third device = the `secondDevice` / `thirdDevice` fixtures (`test` from `e2e/helpers/devices.ts`); offline =
`context.setOffline(true)`. Helpers: `e2e/helpers/auth.ts` (register / login / Sign out), `e2e/helpers/vault.ts`
(local vault, create / edit / read a record of any type by input name (`createRecord`, `editRecord`, `expectRecord`;
login shortcuts with websites and tags), the listed records, desktop search + its options, password issues, Lock from
the sidebar, sync status), `e2e/helpers/a11y.ts` (`expectAccessible`: axe, WCAG 2.1 A / AA, in the current theme;
called inside existing flows, not a spec of its own). The styled `Link` from `@repo/ui` has role `button`; plain wouter
links stay `link`. Every context runs with reduced motion (`playwright.config.ts`, the device fixtures too): no
sidebar collapse transition or sync spin. Sheet, dialog and menu animations ignore it: let them settle before measuring.
Only `cross-origin-isolation.e2e.ts` also runs in WebKit (`webkit` project; `pnpm --filter web e2e:install` installs
it): Safari keeps vaults on disk only with COEP `require-corp`. Its vault test launches a persistent context: WebKit
gives Playwright's ephemeral contexts no OPFS, so a vault there always stays in memory. Linux WebKit (CI) has none
even then, so that test is skipped there and only runs on macOS.

## Web served-code trust

Web served-code trust (`apps/web/vite-plugin-build-integrity.ts`, after the bundle is written): SRI on the asset tags of
`index.html`, then the service worker's precache manifest with each precached file's SRI hash (`public/sw.js` installs
with `integrity`, all or nothing), then `SHA256SUMS` of `dist`. `release.yml` attaches it to the GitHub release
(`web-checksums`); `pnpm --filter web verify:deployment <url> <SHA256SUMS> [Caddyfile]` checks a deployment against it
(files, SPA fallback routes, CSP / COOP / COEP), hourly and after each deploy (`.github/workflows/web-served-code.yml`;
its exit codes tell mismatch, unreachable and error apart, `EXIT_CODES`, pinned by its test).
What it does and doesn't protect against: `docs/security/web-served-code-trust.md`.
The desktop app bundles this build (apps/desktop/CLAUDE.md): `lib/desktop-shell.ts` swaps WebAuthn for Touch ID
(`desktopTouchId`, Settings → Security `TouchIdSetting`) and turns off the service worker there, locks on
`DESKTOP_LOCK_EVENT` (`VaultLock`) and keeps the session in the OS keychain
(`installDesktopShell`, restored by `app/SessionRestore.tsx`; `useLockVault` drops it). Its quick access panel is
a page of its own in its own window (`app/QuickAccessApp.tsx`, picked by `main.tsx`, and `features/quick-access`):
apps/desktop/CLAUDE.md, Quick access; pairing the browser
extension (`app/DesktopExtensionPairing.tsx`, Settings → Security `BrowserExtensionsSetting`) is
`docs/architecture/native-messaging.md`, Pairing.

Updates (`src/register-sw.ts`): navigations are served cache-first, so a release found during a visit installs in the
background and is offered by a "New version available" toast (Reload locks the vault); never activated mid-session
on its own. A version already waiting at startup takes over at once (one auto-reload).

## First load (perf)

The welcome screen loads only the entry path: no SQLite (`ProfileStore` answers reads without opening a registry
that doesn't exist yet, `SqlDriver.exists`), no route chunks (`preloadAllWhenIdle` waits for the service worker's
precache, skipped with Save-Data). Keep it that way: the entry graph is everything `App.tsx` imports statically, and
a chunk is loaded whole, so a tiny shared export (an error class) in a module next to heavy code (OPAQUE in
`login.ts`) pulls that code in; put such exports in their own module (`second-factor.ts`). Workspace packages are
`"sideEffects": false` (CSS excepted) so barrel imports tree-shake. Inspect with `pnpm --filter web analyze`
(treemap at `apps/web/stats.html`). CSS goes through `@tailwindcss/vite` (it rebases the `@fontsource` URLs; the
PostCSS plugin didn't, and the fonts 404ed). `vite-plugin-preload-fonts.ts` preloads the two latin fonts. Serving:
`Caddyfile` sends the `.br` / `.gz` copies `scripts/precompress.ts` writes in `Dockerfile.web` (`encode` for the rest,
static files only), and a missing `/assets/*` is a 404, never `index.html`. It sends COEP `require-corp` (the Vite dev
server too): WebKit has no `credentialless`, and without isolation sqlocal keeps every database in memory. So every
subresource is same-origin; website icons come through `/icons/<host>.ico` (`docs/architecture/records.md`).
`verify:deployment` fetches every file in each encoding, so a tampered precompressed copy fails it too.

## Preferences

Device preferences go through `@repo/client` `usePreference(key, fallback, isValid)` (web store:
`hooks/use-preferences-store.ts`, on `@repo/ui/lib/safe-local-storage`, which never throws when storage is
blocked). Pass a validator: localStorage is user-editable, and a stored value it rejects reads as the fallback. The
security durations use `useChoicePreference(AUTO_LOCK_PREFERENCE)` & co. (`security-choices.ts`, only listed
values pass); the theme is parsed by `@repo/ui-shared` `parseThemePreference`.

## Error handling

- Shared logic lives in `packages/client/src/errors`: `userMessage` (tRPC error code → fixed text, never the
  error's own message), `describeError` (message + short error ID + copyable details: ID, version, platform,
  error name, code, stack frames; **no message text, no record data**) and, from `@repo/util` (not `@repo/client`),
  `logError` / `logWarning`. Never call `console.*` directly (a test enforces it): production logs only the
  error's name, messages can hold secrets.
- `RouteErrorBoundary` (`components/`) wraps the auth, settings and record route groups in `app/routes.tsx`, and the
  `Switch` inside the record and settings layouts. A crash shows the fallback in that view only; navigating clears it.
  `App.tsx` keeps the outermost boundary (`ErrorFallback`, reload only).
- `useGlobalErrorToast` turns `unhandledrejection` / `error` into a toast with the error ID and "Copy error details".
- Never render `error.message` in the UI: use `userMessage(error)`.
- Crash counts: boundaries and the global handler call `reportWebError` → `reportClientError` (`packages/client`):
  server counter by kind / area / platform / release only, nothing from the error. `ClientErrorReporter` (in
  `App.tsx`, inside the providers) arms it while an account session is attached. A new `RouteErrorBoundary` needs
  its `area`. Details and limits: `docs/ops/monitoring.md`, "Client crashes".
- Error reports (opt-in, ADR 0003): the same call captures an allowlisted report (`captureErrorReport`); toggle and
  unsent list in Settings → Security (`ErrorReportsSettings`).
