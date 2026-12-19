# Records: Pass Monitor, favorites, duplicate, tags and search

Record features shared by web and mobile (`packages/client` `records/`, `SortedRecordsProvider`).

The decrypted list (`RecordsProvider` `records`) keeps its identity until a record is added, changed or dropped, so the
filters, counts, tags, sort and search memoized on it don't rerun on a sync that brought nothing (`revision` still bumps
on every re-read). A record is re-decrypted when its `vaultId|version|encryptionNonce` fingerprint changes (a fresh nonce
per encryption; the ciphertext isn't kept a second time). `sortRecords` reads each record's keys once and compares
titles with one `Intl.Collator` (5k records: ~5 ms a sort, was 200–430 ms).

The search matches a deferred query (`useDeferredValue`), so typing in a large vault doesn't wait on the match: the
context's `query` is the field, `search` / `searching` what the results are for, `searchPending` while they trail it
(web: Enter waits for them, previews and the list's scroll-back hold off). Web: `RecordList`'s rows are memoized and
skip layout off screen (`content-visibility`), a folded "By vault" group renders none (5k records: ~15 ms a ↑↓ step,
was ~650 ms, jsdom dev build), and `SortedRecordsProvider` sits above the phone / desktop branch (`routes.tsx`), so
crossing 640px keeps search and filters.

## Pass Monitor and breach check

Pass Monitor (`usePassMonitor`, `records/pass-monitor.ts`; web: its own overlay, `/pass-monitor` from the vault sidebar / phone
`AccountSheet`, `features/pass-monitor/`, see below): login and
Wi-Fi passwords (`monitoredPassword`) across every vault, on the device after decryption. Weak = zxcvbn score < 3 (rated
in chunks, ratings cached per version, never the password). zxcvbn costs 100–500 ms a password: every rating goes through
`strengthWorkerService` (`@repo/crypto/services`; a Web Worker on web, deferred on the JS thread on mobile), incl.
`usePasswordStrength`, never `getStrengthFromString` on the main thread, reused = exact match, duplicates = same username on a shared
website host (the email stands in for a missing username, `loginAccountName`), old = `passwordChangedAt` (fallback `firstCreatedAt`) ≥ 365 days. `passwordChangedAt` is stamped by
`RecordRepository` only (create / a changed password; forms never carry it; an import keeps the backup's) and follows
`password` in `mergeRecord`.
Logins only: insecure websites = a website on `http://` (loopback aside), missing 2FA = a password and no `totp`, the
host (or a domain above it) is in the bundled 2fa.directory TOTP list (`records/two-factor-directory.json`, lazy-loaded;
refresh with `pnpm --filter @repo/client two-factor-directory:update`, MIT, keep the credit); record detail links its
setup docs (`useMissingTwoFactor`). No network request.
Record detail (web `PasswordHealthLine` under a login's or Wi-Fi's password): one line with strength and "Not breached", plus an
"N issues" toggle opening `passwordIssues` (breached, weak, reused, old, missing 2FA, most urgent first; each with its fix:
Change, Show for a single reuse, Set up with the site's 2FA docs, else Add code; Change / Add code only when writable) via `usePasswordHealth`; open state per record until a lock.
Sidebar badge (web desktop `SidebarFooter`): `usePassMonitorIssueCount`, the overview's counts summed (`passMonitorIssueCount`, duplicates aside) with weak only from ratings the Pass Monitor cached and breaches only from stored results, so it runs no zxcvbn and no request.
Web Pass Monitor screen: `PassMonitorProvider` runs `usePassMonitor` + `useBreachCheck` once for the whole overlay
(the list and the open finding share it; the breach check never runs twice). Desktop: a full-screen overlay
(`OverlayHeader`: "N passwords in M vaults", Check again = `useBreachCheck().recheck` (every password, recent results
too), Esc / close to `overlayReturnPath`); left the score and `FindingsList`, right the open finding; `/pass-monitor`
shows the first finding with issues (`defaultFindingPath`). Phone: the overview, each finding a pushed page. Rows
(`MonitorRecordItem`): the record (opens it), the reason as a red pill, and the fix when writable: Change
(`recordPaths.changePassword`: the edit with `?generate`; `EditRecordSheet` reads it once, `useOneShotParam`, and hands
`openGenerator` down to `PasswordField`, which opens the generator right after mounting; shown only when the vault is writable,
the "Change opens …" note too) for weak / reused / old / breached, Edit for insecure websites and missing 2FA.
Security score (`securityScore`, `records/security-score.ts`; web `SecurityScoreCard` atop the Pass Monitor): the mean
per-password health (1 minus the summed `SCORE_PENALTY`s, capped) over `usePassMonitor().monitored`; duplicates don't
count, a breached password keeps it below good. `undefined` while a counted check runs (the breach check too, until its
run ends); a check that is off or failed goes to `skipped` and the card names it.
Breach check (`useBreachCheck`, `records/breach-check.ts`): opt-in per profile + device (`Vault.setBreachCheckEnabled`,
off deletes every result), while the Pass Monitor is open the HIBP range API is asked directly from the client
(`pwnedPasswordHash`: only the 5-char SHA-1 prefix, `Add-Padding`; one request per prefix, 4 at a time, 429 backoff)
for passwords without a result or with one ≥ `BREACH_RECHECK_DAYS`. Results per record version in the profile DB
(`breach_checks`, never synced, pruned to current versions); record detail reads them only (`useStoredBreachCount`).
`api.pwnedpasswords.com` is the one third-party host in the `Caddyfile` CSP `connect-src`.

## Website icons

Favicons (`@repo/ui-shared` `useWebsiteAvatar`, web `WebsiteAvatar` and the form's `WebsiteFavicon`, native
`WebsiteAvatar`) come from `icons.duckduckgo.com/ip3/<host>.ico`, only with Settings → Security "Show website icons" on
(`useWebsiteIconsPreference`, `PREF_KEYS.websiteIcons`, per device, off by default). `PreferencesProvider` feeds it to
`WebsiteIconsContext`; off, no request is made and the avatar is the hue-tinted initial. The website form keeps a row's
icon at its value from when it was focused, so only blurred values are looked up, never keystrokes.

Each caller passes the URL builder (`iconUrl`). Native and the desktop shell use `duckDuckGoIconUrl` (straight to
DuckDuckGo). The web page is cross-origin isolated with COEP `require-corp` (sqlocal's OPFS needs it; WebKit has no
`credentialless`), which blocks DuckDuckGo's images (no CORP header), so web `websiteIconUrl` (`lib/website-icons.ts`)
asks our own origin: `/icons/<host>.ico`, which the `Caddyfile` (and Vite's dev proxy) fetch from
`icons.duckduckgo.com/ip3/<host>.ico` with `Cross-Origin-Resource-Policy: same-origin` and a day's cache. The route
takes DNS labels only (`lib/icon-proxy.ts`, the Caddyfile's `path_regexp` pinned by `website-icons.test.ts`), drops
the query and strips cookies, referrer and `X-Forwarded-*`: not an open proxy. A host it would refuse shows the
initial without a request. The `Caddyfile` CSP `img-src` allows no third-party host; the desktop CSP adds DuckDuckGo
(`apps/desktop/CLAUDE.md`). The setting's hint on the web says our server sees the hosts (`websiteIconsHint`).
Privacy: `docs/security/threat-model-inputs.md` (Website icons).

## Login email

Login `email` (optional, next to `username`): `loginAccountName` (the username, else the email) is the list subtitle,
the autofill username and the duplicates key; search matches both; a foreign import takes an "Email" text field as it.

## Favorites and categories

Favorites (`useToggleFavorite`): `favorite` in the encrypted payload, so a star is a new version (synced, in the
history as "Added to / Removed from favorites", shared with every member of a shared vault; `read` members only see it).
`SortedRecordsProvider` puts starred records in a `FAVORITES_LABEL` group atop the list in every sort (out of their
normal group; the A–Z non-letter group then gets `#`), filters apply, a search stays flat; `sortedRecords` is the shown order.
Web "All vaults" with several vaults (`canGroupByVault`): rows carry a vault letter badge on the avatar (`VaultMark`,
`showVaultBadges`, search results too); "By vault" in `RecordSortMenu` (`groupByVault`, device pref) groups by vault
instead (sort inside, starred first per vault, no favorites group, no badges); its headers are sticky like the
other labels (`sticky-label-interactive`: clickable while pinned, inert once pushed) and fold for the session
(`toggleVaultFold`; folded rows left out of `sortedRecords`).
The list's `categoryFilter` is `all`, `favorites` (starred, any type; no extra group) or a record type; `categoryCounts`
count each for the vault and tags in view (web: desktop `CategorySidebar`, phone `FilterSheet`).
Web: star in the record header (`FavoriteButton`); mobile: header bar item. Rows show a small star.

## Copying secrets

Every copy of a secret (record fields, generated passwords, the recovery key, the two-factor setup key and backup
codes) goes through `@repo/client` `useCopyToClipboard` / `copyToClipboard` (`hooks/use-clipboard-clear.ts`); the apps
only wire their clipboard (`apps/web/src/lib/clipboard.ts`, `apps/mobile/src/lib/clipboard.ts`, both `useCopySecret`).
It awaits the write and resolves `false` on failure (the caller shows an error, never "Copied"), and with the
Clear clipboard preference (Settings → Security) clears after the delay, one pending clear at a time. The clear
leaves newer content alone: it reads the clipboard back where that doesn't prompt (web with `clipboard-read`
granted, Android in the foreground: a background app reads it empty, which counts as unreadable), and on web a `copy` / `cut` in the page drops it; iOS and web without the permission clear
unread. The desktop app clears through the shell, which needs no focus and leaves another app's newer copy alone
(`ClipboardAccess.clear`, apps/desktop/CLAUDE.md, Clipboard auto-clear). A lock runs the pending clear at once (`flushClipboardClear`; web before its reload, which would cancel the
timer). Lint enforces the single path: `no-restricted-properties` on `writeText` (`.oxlintrc.base.json`), and on
mobile `no-restricted-imports` of `expo-clipboard` outside `lib/clipboard.ts`.
Non-secret copies (error details) use the platform clipboard's plain `write`, without the auto-clear.
The browser extension's popup closes before a timer could fire: it copies with `copyToClipboard` and leaves the clear to
a background alarm, armed before a password or TOTP code is handed to the popup, or a generated password is copied
(`apps/extension/CLAUDE.md`, "Popup: search, copy, fill, TOTP and generator").

## Passkeys

A `passkey` record (`recordTypeSchema("passkey", …)`, ADR 0001 D4) holds one WebAuthn credential: `rpId`,
`credentialId`, `userHandle`, `userName`, `displayName`, `privateKey` (PKCS8, base64; ML-DSA-44: the 32-byte seed in
RFC 9881's seed form), `algorithm` (COSE: -48 ML-DSA-44, -7 ES256; a record without one is ES256), `signCount`,
`credentialCreatedAt`, `lastUsedAt`. Only the extension's WebAuthn provider makes one and signs in with it, raising
`signCount` and setting `lastUsedAt` on each sign-in (`apps/extension/CLAUDE.md`,
Passkeys: ML-DSA-44 when the site lists it, else ES256; discoverable, in the personal vault; `RECORD_FORM_LAYOUT`
`fixedFields`): the type picker, the empty list's "New" button and Duplicate leave it out (`CREATABLE_RECORD_TYPES`;
`useDuplicateSource` refuses a passkey source, so a hand-made `?duplicate=` link closes too), and so do the importers
from other managers and the own CSV import (a CSV row of it is skipped). Encrypted and JSON backups keep passkeys: their
import (`importExportData`) restores them. Web and mobile list it with its site as the subtitle (search
matches the site and the username) and show site, username, created and last used; the private key is never shown
or copied. Its form edits title, note and tags only; `recordFromForm` keeps the credential and extra fields.
An existing passkey keeps its algorithm: an ES256 one can't become ML-DSA, the user makes a new one on the site.
Unknown fields (a newer version's) survive decrypt, sync merge, export, import and an edit of any type as written,
inside websites and extra fields too (`recordFromForm` carries over what the type's form schema doesn't name; the
item schemas are loose). Older versions kept only the passkey fields they knew, so one
from before `algorithm` drops it on an edit: the provider then reads the algorithm from the key's PKCS8
(`passkeyAlgorithmOf`). A passkey of an algorithm the provider doesn't know is not listed and never signed.

## Duplicate

Duplicate (web `MoreDropdown`, mobile record "More" menu): opens the create form as a copy, nothing saved until Save.
The URL carries only the source id (web `?new&duplicate=<id>`, mobile `recordPaths.duplicate`); `duplicateValues`
(`records/record-edit.ts`) titles it "(copy)" and drops `favorite` / `passwordChangedAt`; the source's vault is the default
target when writable (`useTargetVault`'s `preferredVaultId`). `read` members may duplicate into a vault of their own
(`useRecordVault().canDuplicate`, never a passkey). A source gone meanwhile closes the form (`useDuplicateSource`).

## Tags and search

Tags (`useTags` / `useTagActions`, `records/tags.ts`; no folders): `tags` in the encrypted payload, the tag list is derived
from the records (no tag entity, nothing on the server). Normalised by `@repo/schema` `tags.ts` (trim, one space, matched
without case, a record keeps the first spelling, lists show the most used); forms refuse a comma (the CSV export joins with ", "), over `MAX_TAG_LENGTH` or
`MAX_TAGS`; stored payloads stay lenient, imports go through `sanitizeTag`. Edited in every record form (`TagInput`:
web `@repo/ui` on base-ui's Combobox, mobile `@repo/ui-native`). `SortedRecordsProvider`'s `tagFilters` (several, all
required, in pick order, session only, AND with vault and category; each dropped once no record of the vault in view
carries it; `toggleTag` / `removeTag` / `clearTags`; `tags` follow the vault filter, selected first, each counted as the
records left if added; a detail chip's `showTag` clears the other filters first) and search's third tier. Search
(`records/record-search.ts`: `parseSearch`, `matchRecords` title → subtitle (a login's email too) → tag with why each matched; a query starting
with `#`, `TAG_SEARCH_PREFIX`, is tag mode) keeps to vault, category and tags; `outsideScope` counts the matches they hide,
`searchAllItems` widens past vault, category and tags (`canSearchAll`: one of them narrows it, a vault only with several)
until the query or the filters change or tag mode starts (`OutsideScope`, also on phones); result rows then mark their vault;
`recentRecords` (session only, search previews excluded); "Create" from no results prefills the title in memory
(`prefillCreateSheet`, gone when the sheet closes or unmounts), never in the URL (`?new=` only opens the sheet); `recentSearches` (text + tags, newest first, once each,
kept when a search opens a record or adds a tag; in memory only and gone on lock, since a query tells which accounts
exist; only those whose tags the vault in view has, `countSearch` counts each there); `searchSections` builds the groups and `useSearchOptions` turns
them into ids + selected state for any search UI; `clearFilters`
drops category and tags, keeping the vault; `listTitle` (mobile app) / `listHeading` (web; the filters show as chips) are shared.
Web desktop: a detail chip sets one, the sidebar's Tags row focuses the search with `#` (`searchTags` via `searchInputRef`);
while the field has focus, `SearchPanel` (`useSearchPanel`, a combobox) replaces the list: scope chips (a scrolling `ChipLane`, Search all items pinned at its end), tags then
records (empty: top tags, recently opened; `#`: tags with checkboxes, Enter toggles, Backspace on the token leaves,
Esc or the field's "Show N esc" pill back to the list); the highlighted record previews once typed or moved by
keys (debounced; never on focus; hovering highlights without previewing, only on a real pointer move), Enter opens it
(`revealRecord`: one the vault, category or tags hide drops them, so the list shows it), Esc or the ✕ in the field's esc chip
restores the record open before; "Search all items" ($mod+Shift+F) sits at the end of the scope row while vault,
category or tags narrow it; the key hints float over the results' foot. Closing the search scrolls the list to the open record; a
filter change that leaves the open record out opens the list's first (none: the empty page, which then says the
filters left nothing and offers Clear filters); list rows show no focus ring, as the results don't (the active fill
marks them); the chips under the list heading remove one or Clear all;
web phone: the list keeps `FilterSheet` (category grid + tags; the non-search way to filter), the ones on as
`ActiveFilterChips` under the title, and the dock's search pill opens `MobileSearchOverlay` (`MobileSearch.tsx`), a
full-screen layer with its own history entry (`search-history.ts`). The field sits on top (Cancel next to it), the
scope chips under it in a scrolling `ChipLane` (filtered: Search all pinned at its end, which runs past the filters for the query; no Clear all), then records only (`useSearchOptions({ withTags: false })`:
no tag rows; a record whose tag matches still shows, marked by the tag). Tags are picked in `FilterSheet`, not in the
search. No `#` tag mode on phones: while mounted the overlay turns the provider's `tagSearch` off, so a leading `#`
is dropped and the rest searched as usual (`parseSearch(query, false)`). Empty, it lists recent searches
(`recentSearches`, session only; a tap reruns text + tags) and recently opened; with tags picked and nothing typed,
their records instead (`useSearchOptions({ listTagged })`, "Tagged #a" / "Logins tagged #a"). Picked tags show in
the scope row as `#tag` chips (as on desktop, `SearchScope`), with "Search all items" beside them to run past the
filters (`searchAllItems`); the field holds only the text. Taps never take focus from the field, so
typing goes on; dragging the results drops the keyboard; in landscape the results get the scope row's space. The search
key only drops the keyboard over the results (a tap opens a record). The layer follows the visual viewport and keeps
drags off the list behind (`@repo/ui` `useViewportLayer`), its ground carried on behind the (translucent) keyboard. Back from a record
opened in it (also once moved, or created from it) lands on the same search with the results' scroll, field focused;
Cancel / Back clears the query and restores the filters (tags, category) and the list's scroll it opened with.
Keyboard mechanics (focus in the tap, holding the keyboard over Back): `apps/web/CLAUDE.md`. Mobile app:
the filters sit in the records header menu. Settings → Tags (web: every tag, filtered and sorted Most used / A–Z
with `filterAndSortTags`) renames (onto another tag merges) or removes one: a new
version per record in one transaction (`RecordRepository.updateMany`), built from the stored head (not the list's copy), records in `read` vaults skipped and counted. `mergeRecord` merges tags
per tag without case.
