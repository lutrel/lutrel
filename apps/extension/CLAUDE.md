# apps/extension

Browser extension for Chrome and Firefox, one Manifest V3 codebase. Cross-cutting rules are in the root `AGENTS.md`.
It becomes a standalone client (own sign-in, unlock, vault copy and sync) on `@repo/client`, `@repo/store` and
`@repo/crypto`.

## Build

`pnpm --filter extension build` runs `scripts/build.ts`: per browser it writes the unpacked extension to
`dist/<browser>/` and packs it as `dist/lutrel-<browser>.zip`. Load `dist/chrome` via chrome://extensions
("Load unpacked") or `dist/firefox/manifest.json` via about:debugging ("Load Temporary Add-on").

- `pnpm --filter extension dev:browser [chrome|firefox]` (`scripts/dev.ts`, default chrome): builds that browser into
  `dist/dev/`, opens it in that browser through web-ext with its own persistent profile (`.dev-profile/<browser>/`,
  git-ignored, so a sign-in survives restarts) and rebuilds on every change in `src/` or `packages/`. web-ext
  reloads the extension after each build that succeeded (it watches `dist/dev/reload-<browser>`, written last); a
  failed build keeps the last good one loaded. `--no-browser` only builds and watches, for a browser of your own
  (agents:  lutrel-session skill, `scripts/ext.sh`). Not named `dev`, so the root `pnpm dev` (turbo) doesn't open a
  browser.
- Plain Vite (rolldown), no WXT. Three builds per browser (`scripts/bundle.ts`): the pages build (background, popup,
  inline menu, save and passkey prompts, offscreen) as ES modules with shared chunks, and each content script on its
  own as one IIFE (`content/index.ts`, and the page-world WebAuthn wrapper `content/webauthn.ts`), because content
  scripts load as classic scripts in both browsers. The background entry differs per browser:
  `background/index.ts` (Chrome service worker) or `background/event-page.ts` (Firefox, hosts the vault itself).
- The Chrome build fails when the service worker or a chunk it imports holds a dynamic `import()` or touches
  `document` (`serviceWorkerProblems`): keep React, SQLite and the client hooks out of `background/index.ts`.
- Both variables below can go in a git-ignored `apps/extension/.env` (`.env.example`): `build` and `dev:browser` load it
  with `node --env-file-if-exists`, and a variable set in the shell wins.
- `EXTENSION_SERVER_URL`: the server's tRPC URL, absolute (default `http://localhost:3000/trpc`). It is built in
  (`import.meta.env.VITE_SERVER_URL`) and its origin is the one `host_permissions` entry: an extension page fetches
  from there without the server's CORS allowlist.
- `EXTENSION_WEB_URL`: the web app's URL, https only (default none). Its host is the biometric unlock's WebAuthn rpId
  (`import.meta.env.VITE_WEB_ORIGIN`) and its origin a second `host_permissions` entry when it isn't the server's.
  Without it the build has no Touch ID. Dev builds need an https domain here: `localhost` is refused as an rpId.
  `VITE_BROWSER` tells the popup which browser it runs in.
- With `EXTENSION_WEB_URL` set, the manifest also holds `RELEASE_ORIGINS` (GitHub's API and download hosts) as host
  permissions, so the popup can verify the web app's served code (see Web app check). The release repo is
  `RELEASE_REPO` in `shared/web-verify.ts`.
- The manifest is generated, never hand-written: `scripts/manifest.ts` (`createManifest(browser, version)`), version
  from `package.json`. Entry paths live in `ENTRY`; the bundle test builds `scripts/fixtures/src/` (entries that
  share one module) and checks that every path the manifest names is in the zip.
- Toolbar and store icons are `icons/<size>.png` (`ICON_SIZES`), rendered by `pnpm --filter web brand:render` with
  every other app's icons and copied into each build.
- The zip writer (`scripts/zip.ts`) is dependency-free and reproducible (fixed timestamps, sorted entries).

## Entry points (`src/`)

```
background/  service worker (Chrome, index.ts) / event page (Firefox, event-page.ts): lock timer, storage.session
host/        the vault host: the web app's providers without a UI (VaultHost) behind a request handler (host-api)
popup/       action popup page, React (asks the background, never the host): unlock, search, copy, fill,
             TOTP codes, password generator, theme and accent; styled with `@repo/ui` and Tailwind
menu/        inline menu page, React, framed into web pages under a login field (web_accessible_resources)
save/        save prompt page, React, framed into the top page after a login form was submitted (same)
passkey/     passkey prompt page, React, framed into the frame whose page asked to create or use a passkey (same)
content/     content script, injected into every http(s) frame: detects login fields, opens the inline menu
             iframe, reports submitted logins, opens the save prompt iframe (top frame), fills the one login
             (or its code) the popup or the menu sends, relays a page's passkey request and opens its prompt;
             webauthn.ts: the page-world (MAIN) wrapper of navigator.credentials.create and get
offscreen/   offscreen document, Chrome only: runs the vault host
shared/      message protocol, entry paths, device preferences (localStorage)
```

## Vault host, unlock and lock

The extension is a client of its own (own profiles in SQLocal, own server session, own sync), on the same `@repo/client`
providers as the web app: `host/VaultHost.tsx` mounts `SessionProvider` / `ClientProvider` / `StoreProvider` /
`RecordsProvider` without a UI, and `HostBridge` maps the background's requests (`HostRequest`: status, sign in, unlock,
lock, restore, logins, credentials, TOTP code, clear clipboard, biometric prompt, unlock, enroll and remove) onto
`signInToAccount`, `useUnlock`, `useLock` and the decrypted records. Sync and live updates run as on web, while the mode
is `online`. The host runs where there is a DOM and workers: Chrome's offscreen document (reason `WORKERS`), created by
the background on demand; Firefox's event page itself. The popup only talks to the background (`askBackground`); only
extension pages are answered (`isExtensionPage`), and from the popup only its own request types and fields
(`isPopupRequest`): a `restore` comes from the background alone. A content script gets a token only, for its login field
report (see Inline menu), its top frame's save prompt (see Save prompt) or its frame's passkey prompt (see
Passkeys), never anything of the vault.

- **Unlocked state.** After an unlock the background keeps the profile id and the login bundle (account key, server
  session; `secretsStore.exportPersistableBundle`) in `chrome.storage.session`: memory only, cleared when the browser
  closes, not readable by content scripts. Never anywhere else, never sent to the popup. A host that starts fresh
  (offscreen closed, event page unloaded, service worker restarted) gets it back (`restore` → `restoreLogin`); one
  whose keys don't open is forgotten. The host reports its own changes (session attached, swapped or dropped,
  signed out elsewhere) so a restore gets the current session. No password and no OPAQUE password are kept: after a
  restore without a live session the vault stays `offline` until the next password unlock.
- **Secret key** (ADR 0008). The popup's sign-in form has the field (docs/architecture/auth.md): `signIn` carries
  `secretKey` (text, `null` none, absent the stored one), `secretKeyStored` asks whether a profile keeps one.
- **Two-factor.** The popup can't answer a prompt mid-login: it sends the code with the sign-in or unlock. None or a
  wrong one cancels the login with `second_factor_required` / `second_factor_invalid`, and the popup sends it again.
- **Remove from this device.** The trash button beside a profile (`ProfileLine`: each one on the locked popup, the open
  one in the unlocked popup's footer) asks inline first (`ConfirmBox`) with the web app's warning
  (`removeVaultDescription`, the unsynced changes from `pendingChanges`). `removeProfile` runs the client's
  `useRemoveFromDevice`: an open profile's Touch ID credential is revoked on the server (best-effort), its session ends,
  the host locks and the profile's database goes. Only then does the background lock (kept state, pending login,
  clipboard), as the revoke needs the session. The account on the server and the desktop pairing (per browser, not per
  profile) stay.
- **Auto-lock.** `AUTO_LOCK_MS` (the web app's default, `AUTO_LOCK_PREFERENCE.fallback`) after the popup was last used:
  a `chrome.alarms` alarm, and the stored `lockAt` checked on every request in case the alarm was missed. Locking
  clears `storage.session`, ends the server session (best-effort) and wipes the host's keys. Browser close locks: both
  `storage.session` and the host are gone (`runtime.onStartup` clears anything left, and the clipboard if a clear was
  still pending: Chrome keeps alarms across a restart). Chrome's alarms fire after 30 s since 120.
- One request at a time in the background (`createBackground`), so a lock never interleaves with an unlock. The
  host numbers its own reports (`seq`) and every reply says how many it had sent; the background drops a report the
  last reply covers (e.g. the lock that opens a sign-in, queued behind it).

## Biometric unlock (Touch ID)

Unlock without the password, as the web app does (`@repo/crypto` `biometric.ts`, WebAuthn PRF), Chrome and Firefox;
for a linked profile the same prompt signs a device login, so the unlock also gets a server session (`online`,
see docs/architecture/auth.md, Web biometric unlock and device login).

- **rpId.** The web app's host (`EXTENSION_WEB_URL`), held as a host permission (Chrome 122+, Firefox 150+): Firefox
  refuses the extension's own origin. Firefox doesn't grant host permissions at install in MV3, so the click asks
  for it first, together with `RELEASE_ORIGINS` (`permissions.request`, `popup/biometric.ts`).
- **Where the prompt runs.** In the popup on Chrome. Firefox closes the popup when the prompt opens (bug 2026687),
  so there the popup opens itself as a small window (`popup/index.html#biometric:unlock:<profileId>` or
  `#biometric:enroll`, `BiometricWindow`), which prompts on a click and closes once done. Never in the offscreen
  document or the event page: without focus the call hangs (Chrome) or fails (Firefox). `getClientCapabilities`
  says Firefox has PRF even where the call fails, so it decides nothing.
- **Enroll.** Unlocked, the popup's Touch ID view (`BiometricView`): `createPrfCredential` with the rpId in the
  page, then `enrollBiometric` with the credential id, the PRF salt, the PRF output (base64) and the credential's
  public key; the host wraps the open vault's account key (`wrapAccountKeyWithPrf`) and stores the material in the
  profile database (`saveBiometricKeyMaterial`, `key_material`, as on web). A linked profile registers the public
  key (`user.registerDeviceCredential`, a password login at most 5 min old: set it up right after a password
  unlock) and marks the material `biometricDeviceLogin` (`VaultStatus.biometricLogin`); without that (offline,
  stale login, no public key) Touch ID only unlocks, and the Touch ID view says so.
- **Unlock.** Locked, the active profile with an enrollment (`VaultStatus.biometric`) offers "Unlock with Touch ID":
  the page asks for `biometricPrompt` (credential id and PRF salt, not secret; with a device login the challenge
  of the login the host just started, `host/device-login.ts`), runs `getPrfOutput` and sends `biometricUnlock`
  with the PRF output, the signed assertion and the form's two-factor code if any; the host unwraps the account key
  (`unwrapAccountKeyWithPrf`), opens the vault (`unlockWithAccountKey`) and finishes the login
  (`connectWithDevice`): `online`. The login's private key and session key stay in the host. A code the account
  asks for and didn't get (or a wrong one) locks again with `second_factor_required` / `_invalid`: the popup (or
  the popout) shows the code field and the user prompts again. Server unreachable: it stays `offline` until the
  next password unlock. A credential the server refuses (revoked, expired) drops the enrollment, as on web. A
  password unlock links the credential to its session (`useLinkDeviceCredential`), renewing it.
- **PRF output.** It opens the account key: it goes only from the prompting page to the host (`isPopupRequest`
  allows it in these two requests), as base64 in extension messaging. The page wipes the browser's buffer once
  encoded, the host the decoded bytes once the KEK is derived; the strings can't be wiped.
- **Removal.** "Remove Touch ID unlock" drops the material (`forgetQuickUnlock`) and, online, the server's copy of
  the credential (`user.removeDeviceCredential`, best-effort). A password change elsewhere
  drops it too, at the next online unlock with the new password here (`useUnlock`, `useConnectServer`:
  `forgetQuickUnlock` whenever a login replaces the password wrap). The credential stays in the OS's passkey store
  (iCloud Keychain): nothing in the extension can delete it.

## Desktop app unlock

Unlock through the macOS desktop app while its vault is open, Chrome and Firefox: pairing and unlock over the app's
native messaging host (`com.lutrel.pass`, permission `nativeMessaging`); messages, cryptography and the app's side in
docs/architecture/native-messaging.md. The background holds the link (`background/desktop.ts` `createDesktop`, one
`runtime.connectNative` port per exchange; the crypto is `@repo/crypto` `native-pairing.ts`).

- **Shown.** The locked popup's active profile gets "Unlock with desktop app" (`DesktopUnlockButton`) only when the
  host answers a `ping` with protocol 2 (`desktopStatus`): no app, an old one, or no permission hides it.
- **Pairing.** The first click pairs (`desktopPair`): a new Ed25519 key and nonce, `pair_request`, then
  `pair_confirm` once the app's challenge came; the popup shows the 6-digit code to type into the app. The port stays
  open in the background until the app answers (up to 2 minutes, `PAIRING_TIMEOUT_MS`; Chrome keeps the service
  worker alive while a native port is open), since the popup closes when the user clicks into the app. Opened again,
  the popup shows the code while it waits (it asks every `DESKTOP_POLL_MS`) and unlocks once paired. The key is
  stored only on the app's `ok`: a cancel (`desktopPairCancel`, closes the port), a refusal or the timeout keeps
  nothing. The outcome is told once.
- **Key storage.** The pairing (the Ed25519 secret key and the last unlock counter) lives in IndexedDB of the
  extension's origin (`background/pairing-store.ts`): content scripts can't read it (unlike `storage.local`), it never
  leaves the background. Not a non-extractable WebCrypto key: the same key must open the answer through its X25519
  form, which WebCrypto can't derive from an Ed25519 key.
- **Unlock.** `desktopUnlock` (profile id): `unlock` with the next counter, stored before it is sent, signed. On
  `ok` the background opens the sealed bundle and hands it to the host as a `restore` of that profile, then keeps it
  in `storage.session` as after a password unlock; a bundle that doesn't open the profile (another account's vault
  in the app) is `failed`. `locked`: the popup says so and keeps the password and Touch ID. `not_paired` (revoked in
  the app): the pairing is dropped and the next click pairs again. The bundle never reaches the popup or a content
  script and is never logged (a parse error, which quotes its input, included).
- **Threat model.** What a local process can do and the residual risks (pairing key readable by a process of the user,
  one shared server session, `failed` after a replay until the counter catches up, after `bad_signature` until
  re-pairing): `docs/security/threat-model-inputs.md`,
  Browser extension unlock through the desktop app.
- **Forget.** The unlocked popup's Desktop app view (`DesktopView`, laptop icon): "Forget desktop pairing"
  (`desktopForget`) drops the stored key. The app lists the pairing until it is revoked there too.

## Web app check

`shared/web-verify.ts` `verifyWebApp(origin)`: fetches the web origin's `/` and `/sw.js`, hashes the decoded bytes
and compares them with `lutrel-web.SHA256SUMS` of the newest two non-draft releases of `RELEASE_REPO`
(only sums hosted on github.com). Result: `verified` (with the tag), `mismatch` or `unavailable` (nothing
compared: no block, no warning, so it fails open: a 5xx, timeout or blocked GitHub fetch hides a swap). The popup
(`popup/web-check.ts`) runs it on open only when `permissions.contains` says the web origin and
`RELEASE_ORIGINS` are granted (Firefox MV3 grants none at install), and on a mismatch shows a warning and
hides the Touch ID unlock button; `requireRelyingParty` asks for both sets of origins on the click, runs the
check again and refuses the unlock and enroll on a mismatch. Background and host don't check. Design and limits:
docs/security/web-served-code-trust.md (Extension check).

## Popup: search, copy, fill, TOTP and generator

- **Logins.** The popup asks for `logins` (query, the current tab's URL): the host answers with `listLogins`
  (`host/logins.ts`): the logins for the tab (`@repo/client` `loginsForPage`: a website on the page's host or a domain
  above it, `hostCoversPage`) and the search's results (the web app's `matchRecords`; all A–Z without a query), at most
  `LOGIN_LIST_LIMIT` each, never a password. Each says whether it fits the tab (`fitsPage`, `loginFitsPage`: a covering
  host, and on an http page a website saved as `http://`). A password leaves the host only for one chosen login
  (`credentials` with its `purpose`), for a copy or a fill. A login with a TOTP secret is marked `hasTotp`. The
  tab's URL is readable through `activeTab` (the click that opened the popup).
  First sync: a new profile starts empty and its records arrive with the first sync, after the host counted the local
  copy ready. While the profile never synced (no stored pull cursor, or a first pull still running over several
  pages; only with a live server session, not on an error, a pause or a failed round, which end nothing by
  themselves) the reply says `syncing` (`host/first-sync.ts`). The popup shows "Syncing…" instead of "No logins
  yet." and asks again every `SYNC_POLL_MS` (it has no push channel) until a list without `syncing` comes, or it
  closes.
- **Copy.** The popup writes the clipboard itself (`popup/clipboard.ts`, `copyToClipboard` without a clear): it closes
  on the click that pastes, so it can't hold a timer. The background arms the `CLIPBOARD_CLEAR_ALARM`
  (`CLIPBOARD_CLEAR_MS`, the web app's default, `CLIPBOARD_CLEAR_PREFERENCE.fallback`) when it serves a password for a
  copy (`purpose: "copyPassword"`), before the password leaves, so a popup closed mid-copy still gets it cleared. A
  username copy arms nothing and leaves a pending clear in place. The same clear is armed for a TOTP code copy
  (`totp`, `purpose: "copy"`) and for a generated password (`armClipboardClear`, sent before the popup writes it).
  The alarm, or a lock with one pending, has the host clear the clipboard (`host/clipboard.ts`: a `copy` command,
  as a page without focus can't use `navigator.clipboard`; `clipboardWrite`, Chrome's offscreen reason `CLIPBOARD`).
  It can't read the clipboard back, so it clears unread, newer content too.
- **Fill.** Only the tab's top frame, only on a click. A login that doesn't fit the tab (`fitsPage` false: a lookalike
  host found by search, an https login on an http page) fills only after the user confirms it. The popup checks the
  content script may run on the page (`permissions.contains`; Firefox and Chrome's "on click" site access can withhold
  it) and else offers "Allow on this site" (`permissions.request`, straight from the click), then asks the host for that
  one login and sends it to the content script (`FillMessage`, `tabs.sendMessage`, frame 0) with the origin the popup
  saw. The content script takes it only from an extension page (`isExtensionPage`), fills only when the page still has
  that origin (`handleFill`), and sends nothing back but whether it filled or why not (no form, or the page `moved`:
  the popup says to open it again) (`content/fill.ts`: the current password field, the username field marked as such or
  the text field before it; a username-first form gets the username). It asks the background nothing but a menu token.
  A tab opened before the content script could run there has none: the popup says to reload.
- **TOTP.** The host makes the code (`totp` → `loginTotp`: the web app's `getToken`) and sends the popup only the
  current code and the seconds it has left, never the secret. Copy as above; "Fill code" goes the way of a fill (top
  frame, on a click, the same confirm for a login that doesn't fit the tab, `canFill`) as a `FillCodeMessage`: the
  content script (`fillCode`) fills one box per digit, else the `one-time-code` field, else one whose name, id,
  placeholder or label says code.
- **Styling.** The popup is built from `@repo/ui` components (Button, Input, Field, Slider, ToggleGroup, Item, Empty,
  Spinner, TotpRing, Tooltip behind `IconButton`) and `@repo/ui/styles/globals.css`, as the web app: no
  CSS of its own, fonts (DM Sans, Bricolage Grotesque, JetBrains Mono) bundled by that stylesheet. Only the pages build
  runs `@tailwindcss/vite` (the content script stays CSS-free); `globals.css` `@source`s `popup/`, so a new
  directory with classes needs one too (`menu/`, `save/`, `passkey/` and `shared/` have one).
  `main.tsx` mounts `ThemeProvider` and `applyStoredAccent` on the extension's own localStorage. Size (360 px
  wide, at most 560 px tall) is set on `body` in `popup/index.html`. Avoid `@repo/ui` components that need `wouter`:
  the popup has no router.
- **Appearance.** `popup/AppearanceView` (the palette button, locked or not): the web app's `ThemeToggle` and
  `AccentPicker` (light / system / dark and the accent) on `ThemeProvider`'s `theme` / `accent`, saved per device in
  the extension's own localStorage (the web app's keys, never synced with it); the inline menu and the save prompt
  read them too.
- **Generator.** `popup/GeneratorView`: the web app's `generatePassword` / `generatePassphrase`, opened with the saved
  generator defaults (`useGeneratorDefaults`, same keys and checks as web, in the extension's own localStorage,
  `shared/preferences.ts`); mode and length changes are for that password only. It runs in the popup, needs no host.

## Inline menu: login fields in pages and frames

- **Detection.** The content script runs in every http(s) frame (`all_frames`). `content/fields.ts` `isLoginField`:
  a current-password field, the username of a sign-in form (`autocomplete="username"`, or the text field before the
  password), or the one username field of a step that asks for it first (email type, or a name / id / placeholder /
  label saying user, login or email): a multi-step sign-in gets the menu on each step. Sign-up (`new-password`) and
  one-time-code fields don't. Focus or a click on such a field opens the menu (`content/inline-menu.ts`); focus
  elsewhere, Escape, a click outside, the field leaving the page or a fill closes it. While open it follows the
  field after scroll, resize and DOM changes, placed at most once per animation frame (`requestAnimationFrame`):
  below the field, else above where only that fits, else shortened to the larger side (a small login iframe clips
  what overflows it).
- **Isolation.** The menu is an extension page (`menu/index.html`, with `save/index.html` and `passkey/index.html` the
  only `web_accessible_resources`) in an iframe the content script puts under the field, styled `!important` against the
  page's CSS. The content script only reports "login field here" (`LoginFieldMessage`, no fields); the background reads
  the frame from the sender the browser reports (`background/frames.ts` `loginFrameOf`: tab, frame id, URL; Chrome's
  `sender.origin` must agree; never message fields), keeps it in `storage.session` under a random token
  (`MENU_FRAMES_LIMIT`, one per frame) and answers the token alone. The iframe opens with it as its hash and asks the
  background for the logins (`MenuRequest`, accepted only from the menu page in the same tab, `menuTabOf`). The
  background asks the host for the frame URL's logins and passes on only those for the page (`loginsForPage`), sending
  the menu titles, usernames and hosts, never a password and never to the content script. A page can read the token from
  the iframe's `src`, but it only opens the menu for that same frame.
- **No probe.** Chrome serves the menu and the save prompt only under a dynamic id it picks per browser session
  (`use_dynamic_url`, what `runtime.getURL` returns for them; the manifest asks for Chrome 130, where it loads in
  iframes), so a page can't probe the fixed extension id for them; Firefox's origin is random per install. Chrome
  redirects the dynamic URL to the extension's own origin, so the background checks the sender URL against that
  (`menuTabOf`), never against `runtime.getURL(ENTRY.menu)`. A page with COEP refuses that redirect unless the iframe
  is `credentialless` (`content/frame.ts` `extensionFrame`, as Bitwarden does). The decision and other managers:
  docs/security/threat-model-inputs.md.
- **One click or confirm.** One click fills only a login with a website of the frame's exact origin (scheme, host,
  port: `loginMatchesOrigin`, `sameOrigin`) in a frame of the top page's origin. A covering domain (a login for
  `example.com` on `a.example.com`), a `www.` difference and every login in a cross-origin frame (origin differs from
  `sender.tab.url`'s, or the browser didn't report the top page) are listed with `confirm`: the menu asks first
  and the background refuses a fill without `confirmed`.
- **Fill.** A click in the menu (`isTrusted`: a page can't script the extension-origin frame) sends `fill` with the
  token; the background checks the login is still listed for that frame, asks the host for its credentials
  (`purpose: "fill"`) and sends a `FillMessage` to that frame (`tabs.sendMessage` with its `frameId`) for the
  frame's origin; the content script fills the field's form (`fillLogin` with the menu's field) as for the popup and
  closes the menu. A fill restarts the auto-lock; opening or listing doesn't. Locked: the menu says to unlock from
  the toolbar (no unlock in the menu), and the background starts no host to tell.
- **Closing.** The menu asks its frame's content script to close it with a `postMessage` (`MENU_CLOSE`, no data),
  taken only from the iframe's own window.
- **Clickjacking.** The page can cover, fade or frame the menu (and the save prompt) to lure a click; three
  checks, each must pass. (1) The page counts a click only once what it acts on (the list, a confirm, the offer)
  was on screen for `MIN_VISIBLE_MS` (500 ms), and on Chrome only once IntersectionObserver v2 (`trackVisibility`)
  reported the page visible and unobscured for as long (`shared/visible-click.ts` `useVisibleClick`; Firefox has
  no v2). (2) The background binds the token to the first menu or prompt frame that asks with it (`framedPageOf`:
  the sender's own `frameId`; `menuFrameId`, `promptFrameId`); any other frame gets `gone`. A save prompt
  token is bound anew each time a top page gets it (`savePromptCheck`), as each page frames its own prompt.
  (3) Before a fill or a save the background asks the content script that framed it (`FrameShownMessage`)
  whether it saw its iframe shown for `MIN_VISIBLE_MS` without a break (`content/frame.ts` `watchShown`,
  `frameShown`: still a child of the root, not hidden, faded, filtered, clipped, masked or blended, nor the root,
  and no positioned later sibling, root `::after` or top-layer element over it; sampled every 50 ms and on
  every style change of the frame or the root), and on Firefox that the iframe is the bound frame
  (`runtime.getFrameId`). No answer is no: the menu fills nothing (`hidden`), the prompt saves nothing and
  says so. What stays possible: docs/security/threat-model-inputs.md.

## Save prompt: save and update a submitted login

- **Capture.** `content/capture.ts` reports a login form the user submits (a trusted `submit`, a click on a form's
  submit control or on a button of a sign-in without a form, Enter in a field; a page's synthetic events don't
  count), once per distinct login: the typed password (a sign-up's or a change's `new-password` one, else the last
  filled one) and the username next to it, or the one a username-first step asked for (memory only). The message
  (`CapturedLoginMessage`) carries those two fields alone, at most `MAX_CAPTURED_LENGTH` each; it gets no answer.
- **Pending login.** The background takes the origin from the sender frame (`loginFrameOf`, as for the menu) and
  keeps one pending login (the newest wins: origin, username, password, tab, a random token, and the top page's
  origin as the browser reports it, only when that page is on the capturing frame's site, `onCapturedSite`: never
  an http page around an https frame) in `storage.session`.
  It is dropped after `PENDING_LOGIN_MS` (5 min, `PENDING_LOGIN_ALARM`), on a lock (Lock, the auto-lock, a sign-out
  from elsewhere; not a failed unlock), when saved or dismissed, and with the browser. The action icon's badge
  shows it. Captured while locked, it waits: no host starts; the popup offers it after the unlock (`pendingLogin`,
  `savePending`, `dismissPending`). Captured while unlocked, it is kept only if the vault doesn't hold it already.
- **Offer.** The host decides (`host/save-login.ts` `saveOffer`): nothing when a login saved for exactly the frame's
  origin (`loginMatchesOrigin`) with exactly that username has that password; the update of such a login in a
  vault the user can write; nothing when the only matches are read-only; else a new login for the origin (titled
  by its host, `newLoginValues`) in the personal vault. A login captured without a username (a change-password
  form that has no username field) matches every login of the origin: the update of the one writable match, or,
  with several, a choice (`choose`: their titles and usernames, `LoginChoice`; Update stays off until one is
  picked). A covering domain never gets an update. The popup and the prompt get the offer (`SaveOfferView`: kind,
  title or choice, host, username), never a password. Saving goes through the host (`saveLogin`), which recomputes
  the offer and writes only what the user saw (the update of that `recordId`, offered or picked from the choice,
  `offersUpdateOf`, or a new login without one); a save restarts the auto-lock, an offer doesn't.
- **In-page prompt.** Unlocked, the background tells the tab's top frame to ask (`SavePromptMessage`, no token:
  that frame may show another site by then). A sign-in usually navigates, so the top frame of every page also asks
  once on load (`savePromptCheck`: the pending login of its tab, unlocked only). The token goes only to a top page
  on the site of both the capturing frame and the top page it was captured on (`onCapturedSite` with each: the
  same host or one covering the other, never http after https; not a sibling host) and none when the browser
  didn't report the captured top page. A sign-in on `login.example.com` that lands on `app.example.com` gets the
  popup's offer only, by decision: telling siblings of one site from strangers on a hosting domain (`alice.github.io`,
  `bob.github.io`) needs the public suffix list, a dependency (`tldts`) and its updates that this one prompt doesn't
  justify. A login submitted in a frame of another site (an SSO iframe, or a page framing another site's form to
  clickjack the prompt) gets no in-page prompt at all; it and any login elsewhere wait for the popup. The content script
  (`content/save-prompt.ts`) frames `save/index.html#<token>` in the top right, styled as the menu (`content/frame.ts`).
  The page asks the background for its offer by the token (`SaveRequest`, accepted only from the save page in the same
  tab and bound frame), saves (after the checks in Inline menu, Clickjacking) or dismisses on a trusted click, and
  closes with a `postMessage` (`SAVE_PROMPT_CLOSE`) taken only from its own window.

## Passkeys: create and sign in on websites (WebAuthn provider)

A page's `navigator.credentials.create` with `publicKey` options can save a `passkey` record
(docs/architecture/records.md, Passkeys) in the personal vault instead of the OS dialog, and its
`navigator.credentials.get` can sign in with one (see Sign in). Chrome and Firefox (128+, `world: "MAIN"`); Safari
is a separate wrapper.

- **Page-world wrapper.** `content/webauthn.ts` (`ENTRY.webauthn`, a second `content_scripts` entry: `world: "MAIN"`,
  `document_start`, `all_frames`) runs in the page's own JavaScript world before its scripts, the only place that sees
  the page's `navigator.credentials`. It replaces `CredentialsContainer.prototype.create` and `get` with Proxies of the
  browser's functions under the same property descriptors (name, length and the descriptor stay the browser's;
  `Function.prototype.toString` of a Proxy differs, see threat model). It gets no extension API and no vault data: only
  the request, as the page made it, and the response the page would get anyway. A request without `publicKey`, with
  `mediation: "conditional"` or with options the browser would refuse goes to the browser's `create` untouched; for
  `get` also `mediation: "silent"`, a request that asks for another credential type too (`password`, `identity`, …)
  and an `allowCredentials` list without one usable id.
- **Bridge.** Page world and content script talk over `window.postMessage` (`shared/webauthn-bridge.ts`:
  `BRIDGE_PAGE` / `BRIDGE_CONTENT`, each side taking only `event.source === window`); the page sees every message,
  so nothing secret goes through. The wrapper resends the request until the content script (which starts at
  `document_idle`) acks it, for `ACK_WAIT_MS` (2 s), then calls the browser's `create` and posts an abort. The content
  script (`content/passkey-bridge.ts`) checks the request (`isPasskeyCreateRequest`: exactly its fields, WebAuthn's
  sizes) and sends it to the background (`PasskeyCreateMessage`); one request at a time per frame, a new one cancels
  the open one. The page's abort signal and `timeout` (clamped to 10 s – 10 min) end the call as they would the
  browser's and drop the request (`PasskeyAbortMessage`).
- **Which requests.** The background (`background/passkey-request.ts`) takes the origin from the sender
  (`loginFrameOf`) and answers `native` (the browser's own `create`) for: a frame of another origin than the top page
  (the permissions policy for cross-origin frames is the browser's to check), a page that is neither https nor http
  on `localhost`, a page on an IP address, an rpId that isn't the frame's host or a domain above it of at least two
  labels (`passkeyRpId`; no public suffix list, as for the save prompt), algorithms without ES256 or ML-DSA-44
  (`passkeyAlgorithm`), a request that
  isn't for a discoverable credential (`residentKey` `required` or `preferred`, or `requireResidentKey`) and one for a
  `cross-platform` authenticator. Otherwise it keeps one pending request (`storage.session`, `PASSKEY_REQUEST_MS`,
  10 min; the newest wins, the older one is cancelled) and answers a random token, locked or not.
- **Prompt.** The content script frames `passkey/index.html#<token>` in the top right of the requesting frame
  (`startPasskeyPrompt`, styled as the save prompt). The page asks the background by the token (`PasskeyRequest`,
  only from the passkey page in the same tab, bound to the first prompt frame that asks): `offer` (the rpId and the
  account, `PasskeyView`), `create`, `native` or `cancel`. Locked, it says to unlock from the toolbar and asks again
  every `LOCKED_POLL_MS`; no host starts to tell. The host answers whether the vault holds one of the request's
  `excludeCredentials` for the rpId (`passkeyOffer`): then the prompt says so, offers no save, and its close rejects
  with `InvalidStateError`, as WebAuthn does after the user's consent. Cancel rejects with `NotAllowedError`. "Use
  browser passkey instead" has the page call the browser's own `create` with its own options (a click in the frame
  is user activation for the page too).
- **Create.** Save counts under the inline menu's clickjacking checks (trusted click, `MIN_VISIBLE_MS`,
  IntersectionObserver v2 on Chrome, the bound frame, the requesting frame's content script check with
  `frameShown` page `passkey`). The host (`host/passkeys.ts` `createPasskey`) makes the key pair of
  `passkeyAlgorithm`: ML-DSA-44 (COSE -48) whenever the page's `pubKeyCredParams` list it, else ES256 (-7; none
  listed is WebAuthn's default). ML-DSA-44 is `@repo/crypto` `ml-dsa.ts` (@noble/post-quantum: WebCrypto has no
  ML-DSA in every browser; not audited, no constant-time claim), ES256 WebCrypto. Then a 16-byte credential id,
  the client data (`webauthn.create`, the frame's origin, `crossOrigin: false`) and a `none` attestation (rpId
  hash; flags UP, UV, BE, BS, AT: unlocked and confirming counts as user verification, a
  synced record as backed up; sign count 0; zero AAGUID; COSE key EC2, or AKP for ML-DSA-44 with the raw 1312-byte
  key as `pub`, RFC 9964), saves the record (`privateKey`: PKCS8, base64, for ML-DSA-44 the 32-byte seed form of
  RFC 9881; `algorithm`) and only then answers. `getPublicKey()` gives SPKI and `getPublicKeyAlgorithm()` the
  algorithm. The background sends the response to the requesting frame
  (`PasskeyResultMessage`, `tabs.sendMessage` with its frame id); the content script closes the prompt and hands it
  to the page world, which resolves with an object of the page's `PublicKeyCredential` prototype. The private key
  never leaves the host. A save restarts the auto-lock; an offer doesn't.
- **Sign in.** A `get` takes the same way (`PasskeyGetMessage`, `isPasskeyGetRequest`; the background's
  `passkeyGet`, the rpId rules of `passkeyRpId` through `passkeyGetRpId`; cross-origin frames and other rpIds go to
  the browser's `get`) and waits as the one pending request. Locked, the prompt says to unlock from the toolbar. The
  host lists the vault's passkeys for exactly that rpId (`passkeyAccounts`, `passkeysFor`: never one of a domain
  above or below, limited to `allowCredentials` when the page gave any) as `PasskeyAccount`s (title, user name,
  display name, credential id); none: the background answers `native` and the page calls the browser's `get`, as on
  "Use browser passkey instead". The
  prompt lists them ("Sign in as …"); a click on one (the clickjacking checks of Create) sends `sign` with its
  credential id. The host (`signPasskey`) builds the authenticator data (rpId hash; flags UP, UV, BE, BS; the
  record's `signCount` plus one), the client data (`webauthn.get`, the frame's origin, `crossOrigin: false`) and
  signs `authenticatorData || SHA-256(clientDataJSON)` with the record's key and algorithm (`passkeyAlgorithmOf`:
  ES256 DER-encoded, ML-DSA-44 the raw 2420 bytes; a record without `algorithm` is ES256 unless its key is an
  ML-DSA-44 seed; an unknown algorithm is never listed or signed), saves the new sign
  count and `lastUsedAt` on the record (they sync; a read-only shared vault's record signs with its count as is) and
  only then answers. The page resolves with a `PublicKeyCredential` whose response is of its
  `AuthenticatorAssertionResponse` prototype (`userHandle`: the record's). A sign-in restarts the auto-lock.
  Conditional UI (`mediation: "conditional"`, autofill of passkeys) is not served: the browser's `get` takes it.

## E2E tests

`pnpm --filter extension e2e` (Playwright, specs `e2e/*.e2e.ts`; the root `pnpm e2e` runs it after the web suite):
the real-browser behaviours the jsdom tests can't show. Global setup builds the Chrome extension against the test
stack into `dist/e2e/`, starts the web E2E stack (`apps/web/e2e/global-setup.ts`, see `apps/web/CLAUDE.md`) and
serves the fixture pages (`e2e/helpers/site.ts`: a strict CSP whose `frame-src` omits the extension, the same page
under `localhost` and `127.0.0.1` for a cross-origin frame). One persistent Chromium context per worker
(`launchPersistentContext` with `--load-extension`, channel `chromium` for headless) holds an account made in
the web app and signed in from the popup (opened as a tab); the specs share its vault and run in order. Covered:
the save prompt while unlocked and an inline menu fill on a CSP page; a one-click fill and the top page's prompt
for a same-origin frame (the browser reports `sender.tab.url` without `tabs`); the menu inside a small
cross-origin frame stays whole; a capture while locked, the badge, and the popup's offer after the unlock; an
ES256 and an ML-DSA-44 passkey, each created from the prompt on a fixture page, which a second request excluding it
finds in the vault and a sign-in on that page then uses.
The menu and the prompt count a click only after `MIN_VISIBLE_MS`: `waitUntilClickable` waits that out.

**Firefox is a manual check**: Playwright can't load an extension into Firefox. Run the same flows by hand in
`dev:browser firefox` before a release that touches the content scripts, the menu or the prompts.

## MV3 constraints

- **The background is short-lived.** Chrome stops the service worker after about 30 s without events (and Firefox
  unloads an idle event page too). Memory there is lost on every restart: anything that must outlive it goes to
  storage, and whether an unlocked vault survives a restart is an unlock-policy decision, not an accident. Register
  listeners synchronously at the top level, or the event that wakes the worker is lost.
- **Chrome's background has no DOM.** A service worker can't run SQLocal (it needs a Worker with OPFS sync access
  handles) or anything else that needs `document`. That work runs in the offscreen document (`chrome.offscreen`,
  `offscreen` permission); the background creates it on demand and talks to it by messages. Chrome may close it too.
- **Firefox has no offscreen API.** Its MV3 background is an event page (`background.scripts`) with a DOM, so the
  same code runs there directly. `needsOffscreen(browser)` decides which path a build takes.
- **CSP.** MV3 extension pages forbid remote code and `eval`; SQLite's and Argon2's WASM need `'wasm-unsafe-eval'` in
  `content_security_policy.extension_pages` (`EXTENSION_PAGES_CSP`). It sets no `style-src` or
  `font-src`, so bundled fonts and the inline styles base-ui sets load.
- **Firefox host permissions.** A user can withhold `host_permissions` in Firefox; then the server's CORS allowlist
  (`CORS_ORIGIN`) decides, and it doesn't list the extension's origin. The biometric unlock asks for the web app's
  (its rpId) on the click.
