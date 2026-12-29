# Threat model inputs: local vaults and device loss

Input for the security whitepaper (*Security whitepaper (threat model + key hierarchy)*). It covers
what offline-first (ADR 0001) changed: a vault can live on a device only, and every device keeps
a full encrypted copy of its profiles. The key hierarchy and the server side are described in
`CLAUDE.md` (Key Hierarchy, Authentication Flow, Request Authentication).

## Assets on a device

One SQLite database per profile (web: OPFS via SQLocal; browser extension: OPFS via SQLocal in the
extension's own origin, apart from the web app's; mobile: expo-sqlite in `Documents/SQLite` / `files/SQLite`; desktop
app: plain SQLite files in `~/Library/Application Support/com.lutrel.pass.desktop/databases/`, mode 0600 in a
0700 directory) plus the device registry (`lutrel-profiles`). The desktop files have no encryption of their own:
any process running as the user can read them, and Time Machine backs them up; what they expose is what any device
copy does (the table below: records and keys stay encrypted, the plaintext metadata does not).

| Data | Protection |
| --- | --- |
| Record payloads, vault name/icon/colour | XChaCha20-Poly1305 under the vault key, AAD binds `cryptoVersion/stage/vaultId/recordId` and, for a synced (sealed) version, its `version/keyVersion/state` (records), or `vaultId` (meta). Unsent versions (drafts) bind only record and vault; the stage follows from `syncState`, never from the server |
| Vault keys, sharing private key (X-Wing seed + X25519 sender key) | wrapped by the account key (AAD: `vaultId` + `keyVersion` / `keyVersion`) |
| Earlier vault keys (after a rotation) | each wrapped by the key that replaced it (AAD: `vaultId` + `keyVersion`); whoever holds the current key opens them all |
| Vaults lost or left with unsent changes (`revoked_vaults` / `revoked_records`) | the vault's last wrap and chain (as above) and the latest unsent version of each record, under the vault key, until the user copies or discards them |
| Pinned peer keys (`peerKey:<userId>`), removed members (`removedPeer:<vaultId>:<userId>`) in `key_material` | plaintext public keys of other users this device shared with, and whom it removed from which vault (who you share with is visible) |
| Account key | wrapped by the Argon2id password KEK (this device's own wrap, never sent to the server, ADR 0007), and by the recovery KEK (needs the recovery key to open): `local` profiles keep that recovery wrap + the recovery verifier, `linked` ones the server's recovery wrap without the verifier, refreshed by every login (since 2026-10-23, for a password reset offline) |
| Secret key (`secretKey` in `key_material`, web and browser extension; ADR 0008 D4) | plaintext, like the rest of the profile: whoever holds the profile database holds it, and with the server's data and the OPRF seed could guess the password at the KSF's cost again. Alone it opens nothing on the device (the password wrap doesn't use it). Deleted with the profile, kept on sign-out |
| Desktop secret keys (`apps/desktop`, macOS; ADR 0008 D4) | per profile a keychain item of its own, not in the profile files. With the data protection keychain usable (signed release builds): service `com.lutrel.pass.desktop.secret-key`, `WhenUnlockedThisDeviceOnly`, no biometry, so never in a backup. Else (unsigned and most dev builds): the login keychain (service `com.lutrel.pass.desktop`, account `secret-key:<profileId>`), in Time Machine under the login keychain's password. Read without a prompt by any script in the main window or the quick access panel (`secret_key_read`; only the main window may write or delete), which can already read the unlocked keys from memory. Deleted with the profile, kept on sign-out |
| Setup code (Settings → Security → Add a device; ADR 0008 D5) | email and secret key, unencrypted, as a QR code and text on screen after the master password, in an unlocked vault; never written to a file, gone on close and lock. A photo or screenshot of it holds the key. Copying it puts it on the clipboard (auto-cleared as other secrets; a clipboard history or sync keeps it) |
| Mobile secret keys (`apps/mobile`; ADR 0008 D4) | per profile a Keychain / Keystore item of its own (`lutrel.secret-key.<profileId>`, `expo-secure-store`), not in the profile database. `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`, no biometric gate: the app reads it without a prompt, and it never moves to another device with a backup. Deleted with the profile, kept on sign-out; on iOS a Keychain item outlives an uninstall of the app |
| Pending link (`pendingLink` in `key_material`; a `local` profile's link with a secret key, from before its registration until the checked login, a local recovery or the pending link of another email that replaces it; ADR 0008 D4) | XChaCha20-Poly1305 under the account key (AAD `lutrel/pending-link/v1`): the account's email, the secret key and the account's new recovery wrap and verifier. A backup taken while it exists holds that key, under the account key; no password or server wrap |
| Vault kit (`vaultKit` in `key_material`; a `local` profile made by "Create a vault" with an account, from its creation until the successful link or a local recovery; ADR 0008 D4) | XChaCha20-Poly1305 under the account key (AAD `lutrel/vault-kit/v1`), so readable only once unlocked: the email on the emergency kit and whether it holds a secret key; no key, wrap or verifier |
| Pending recovery (`pendingRecovery` in `key_material`; a `linked` profile's password reset made on the device, until the server took or refused it) | XChaCha20-Poly1305 under the account key (AAD `lutrel/pending-recovery/v1`): the old recovery key's proof (`recoveryAuthKey`, never the key), the new recovery wrap and verifier, and the secret key the reset chose (ADR 0008 D7, or none): a backup taken while it exists holds that key, under the account key; no password or server wrap |
| Web biometric enrollment | account key, wrapped with a WebAuthn-PRF-derived key (`packages/crypto/src/biometric.ts`), plus the credential id. A linked profile logs in to the server with the credential itself (device login: the server holds its public key, the private key stays in the authenticator), so nothing stored on the device logs in |
| Browser extension biometric enrollment (`apps/extension`, Touch ID) | as the web one: the account key, wrapped with a WebAuthn-PRF-derived key, plus the credential id and the PRF salt, in the extension's profile database (`key_material`). The credential's rpId is the web app's host (a host permission; the extension's credential is not the web app's): code on that domain can prompt for it too and, with the credential id and PRF salt (only in the extension's database), would get the same PRF output, still behind the user's Touch ID (see web served-code trust). A linked profile logs in with the credential as web does (device login: the server holds its public key and takes its assertions only from the extension origins it is configured with, `EXTENSION_ORIGINS`, with the web app's host as rpId), so nothing stored on the device logs in; code on the web app's domain that prompts for the credential could sign a device login too, behind the same Touch ID. Dropped by Remove Touch ID unlock (online, the server's copy too) and when a login here replaces the password wrap (a password change elsewhere); the credential itself stays in the OS passkey store |
| Browser extension unlocked state (`apps/extension`, while unlocked) | the profile id and its login bundle (account key + server session: session id, `authKey`, salt) in `chrome.storage.session`, so the vault reopens after the browser stops the background or the offscreen document. In memory only (never written to disk by the browser), cleared on browser close, on the auto-lock (the web app's default, 15 min without using the popup), on Lock and on a sign-out from elsewhere; readable by the extension's own pages only (default `TRUSTED_CONTEXTS`, not content scripts), never sent to the popup. No master password and no OPAQUE password; a site's login captured from a submitted form (origin, username, password) waits there too, also while locked, for at most 5 min (see Browser extension save prompt). The extension's preferences (generator defaults & co.) sit in its `localStorage` (no key material); a TOTP secret stays in the vault host, the popup gets only the current code |
| Browser extension desktop pairing (`apps/extension`, Chrome and Firefox) | the Ed25519 secret key paired with the desktop app and its last unlock counter, in IndexedDB of the extension's origin (on disk, in the browser profile; not readable by content scripts or web pages, never sent to the popup). Whoever holds it gets the paired profile's login bundle from the running desktop app while that profile's vault is open there (see Desktop extension pairings). Not a non-extractable key: it must also open the app's answer through its X25519 form. Stored only once the app confirmed the pairing; dropped by Forget desktop pairing and when the app answers `not_paired` (revoked there) |
| Native messaging channel (`apps/desktop`, macOS) | between the browser's host process (`lutrel-native-host`) and the running app: a Unix socket `~/Library/Application Support/com.lutrel.pass.desktop/nmh/app.sock` (directory 0700, socket 0600, the app answers only a peer of its own user), one connection per request. Holds nothing at rest. In flight: pairing messages (public key, nonces, signature), signed unlock requests and the sealed login bundle (encrypted to the paired key; the host relays it and never logs it). The browser frames it over the host's stdin / stdout. Any process of the same user can connect to the socket or start the host, so nothing on the channel is trusted without the paired key's signature (see Browser extension unlock through the desktop app) |
| Mobile login bundle | account key (+ optional server session) in Keychain / Keystore, `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`, read behind the OS biometric/passcode prompt; plus an unguarded marker item per profile that only says a bundle exists (no key material) |
| Desktop login bundle (`apps/desktop`, macOS) | the unlocked profile's id and login bundle (account key + optional server session) in one login-keychain item (service `com.lutrel.pass.desktop`, account `session`), written on unlock, read without a prompt on start, so a restart reopens the vault without the password. Never in a file of the app's or in `localStorage`. Dropped on every lock (screen lock, fast user switching, display sleep, sleep, closing the window, the idle lock, Lock), sign out and profile removal; a quit while unlocked keeps it. Readable by the app's own process (the item's ACL; an unsigned build asks the user after each rebuild) and by any script in its window through the three session commands the window is granted (`apps/desktop/src-tauri/capabilities/main.json`), which can already read the unlocked keys from memory. The quick access panel's window (same bundled code, `capabilities/quick-access.json`) is granted the same three: it reads the item each time it opens and holds the unlocked keys only while it is open (the window and its page are destroyed on close; the shell's locks and quit close it first, the main page's own lock and sign out when they drop the item, after the main page's keys are wiped); no copy is kept by the shell |
| Desktop Touch ID enrollment (`apps/desktop`, macOS) | the account key, wrapped with a key derived from a random 32-byte secret, in the profile database (as the web enrollment); the secret in a data protection keychain item per profile (service `com.lutrel.pass.desktop.touch-id`) with `kSecAccessControlBiometryCurrentSet` and `WhenPasscodeSetThisDeviceOnly`: only a Touch ID match of the currently enrolled fingers releases it (no password fallback, never synced or backed up), and macOS invalidates it when fingers are added or removed. Neither half opens the account key alone. The secret also derives the device key (Ed25519 + ML-DSA-65, never stored) whose public half a linked profile registers with the server: the server sign-in needs the same Touch ID match, nothing stored on the device logs in on its own, and copying the profile database or the login keychain to another Mac gives no server credential (ADR 0004). Any script in the app's window can call `biometric_unlock` (the capability grants it), but it still needs the user's finger, and such a script can already read the unlocked keys from memory; with the finger it could also sign a device login, as the window itself does. Dropped by turning Touch ID off in Settings (online, the server's credential too), password change / recovery (`forgetQuickUnlock`; the server deletes every credential), profile removal, and when the OS invalidated it (the device key is gone with it, so the server's credential can't sign again); revoking the Mac's session on another device deletes its credential |
| Desktop extension pairings (`apps/desktop`, macOS) | the public Ed25519 keys of the browser extensions paired with the app, each with its Lutrel profile, browser label, pairing time and last unlock counter, in one login-keychain item (service `com.lutrel.pass.desktop`, account `native-messaging-pairings`), not a file, so a process that can only write the user's files can't add a key. No secret: a copy lets nobody unlock. A paired key gets the profile's login bundle (account key + server session) from the running app while that profile's vault is open there, encrypted to the key, for a request it signed with a fresh counter (`docs/architecture/native-messaging.md`; the copies of the answer's ephemeral secret inside curve25519-dalek's multiplication are not wiped); whoever holds the extension's private key (in the browser profile) gets that bundle as the extension does after a password unlock. Pairing needs the 6-digit code the extension shows typed into the app and Touch ID. Revoked in Settings → Security; profile removal leaves the entry, which then unlocks nothing (its profile never opens again) |
| Mobile autofill entries (only while the OS has the app's autofill on) | per profile, every login with a password (title, username, password, website hosts) in one file, encrypted to a device-only key: iOS a Secure Enclave P-256 key (ECIES), `WhenPasscodeSetThisDeviceOnly` + `biometryCurrentSet`; Android a Keystore RSA key wrapping a per-write AES-GCM key, strong biometric, usable 15 s after it, invalidated by a new enrollment. Encrypting needs no prompt (the public half); only the credential provider extension after Face ID / Touch ID (iOS, files and key shared through the app group and keychain access group; `AutofillVault.swift`) or `AutofillAuthActivity` after the biometric match (Android, `AutofillVault.kt`) reads them back. App group / `noBackupFilesDir`, excluded from backups. Kept across a lock, dropped on sign out (here or from another device), profile removal, recovery / password change (`forgetQuickUnlock`) and, once the profile is next open, when the OS autofill is off. iOS also hands the system a username + host per login (QuickType bar suggestions, `ASCredentialIdentityStore`), no password |
| Mobile autofill "Create login" / "Save to Lutrel" (pending logins) | a login created or saved in the OS autofill (title, website, username, password), one file each, named `<profileId>.<loginId>.pending`, encrypted to the same device key as the autofill entries (encrypting needs no prompt; plaintext only in the extension / activity while the form is open). Same directory, excluded from backups. Read by the app behind a biometric prompt on its next unlock, written into the vault (outbox) and deleted. Dropped with the profile, and with the device key (a new biometric enrollment) — a login created then is lost from Lutrel, though the site already has it. Android passes a save's typed username / password through the system to the save form (`PendingIntent`, as the system's own `SaveRequest` does), and the fill list hands the profile labels and generator settings to the create form the same way |
| Known vaults (`known_vaults`) | plaintext: every vault id this device accepted, its kind and the highest key version seen, kept after the vault goes (continuity checks on the server's vault list) |
| Breach check results (`breach_checks`, `profile_settings`; only once the user turned the check on) | plaintext: which record versions' passwords are in known breaches and how often, and when they were checked; no password, hash or hash prefix |
| Kit of an unconfirmed sign-up (`sign-up-kit:<email>` in the app's preferences, mobile only: MMKV, not the profile database; in an iOS backup, not in Android's) | plaintext: the email of the sign-up and a SHA-256 per attempt, and per password reset since, over the new recovery wrap (salt, ciphertext, nonce), or only the finding that the kit isn't the account's. No key, wrap or verifier, and none can be derived from it; whoever reads it learns that someone tried to sign up with that email here, whoever changes it can at most suppress or cause the notice. Written before the sign-up's first request; deleted when the sign-up is confirmed or found not in use, or by the next sign-in to that email (on a mismatch once the notice is read). Without any of these it stays, also after a profile is removed |
| **Plaintext metadata** | email (`profile`, registry), local vault display name, record and vault ids, vault kind and role, record version counts, timestamps (created/updated/deleted, `clientUpdatedAt`, `lastUsedAt`, `lastExportAt`), sync state and outbox bookkeeping |

The mobile share extension / `ShareActivity` store nothing: the shared text goes to the app in a
`lutrel://share` link (any app can open one), and only prefills a new login the user still has to
save; while locked it waits in memory until the unlock.

Keys in memory: web holds them in memory only (a reload locks); `secretsStore.wipe()` / lock
clears them, and a lock drops the decrypted records, the vault list and the cached password ratings
(`RecordsProvider`; a decryption still running when it locks is discarded). The master password is never kept after an unlock: OPAQUE only ever gets
`deriveOpaquePassword(password, email, secretKey?)`, and that buffer is what a linked profile keeps (wiped on
lock, once online, or after biometric enrollment) to reconnect; it is never stored. It logs in to the account, and a weak
master password can be brute-forced from it (one HKDF per guess; with a secret key only together with that key). A
typed secret key is a string in the form, and in the extension it crosses the popup's messaging to the vault host as
text. JavaScript gives no guarantee
that strings (the master password while typed, the base64 handed to opaque-ts for one login) are
gone.

## Local-only vault (`local` profile)

- **No server copy.** The device database is the only copy. Losing the device, clearing site
  data, browser eviction of OPFS (mitigated by `navigator.storage.persist()`, not prevented) or
  "Remove from device" loses the vault unless an export exists. Mitigations: backup reminder
  every 7 days without an export (`isBackupReminderDue`), encrypted export, "Create online
  account" (ADR 0001 D9, D12).
- **No rate limit on guessing.** Unlock, password change and recovery all run on the device, so
  the only brake on guessing the master password is Argon2id. A copy of the database allows
  unlimited offline guesses against the password wrap. Its cost is the set the creating device
  could afford (`PASSWORD_KEK_PARAM_SETS`): 128 MiB × 3, or on a slow device the floor of
  64 MiB × 3 (both p = 4).
- **Recovery on the device.** The recovery wrap is stored next to the password wrap. Either the
  master password or the recovery key opens the account key; the recovery key is never stored.
- **No server-side revocation.** Nothing can be revoked remotely: a stolen copy stays as strong
  as the master password it was taken with, even after a password change on the device.

## Linked profile (account on the device)

Same local copy as above, so the same offline-guessing exposure: the device's password wrap
can be guessed against without limit. The server never gets that wrap (ADR 0007). Additionally:

- **The server's copy.** The account key there is wrapped with a key from OPAQUE's `export_key`, which depends on the
  password and on `OPAQUE_OPRF_SEED`. The database alone allows no offline guessing of the master password; the
  database together with the seed (host compromise, or backups of both in one place) does, at the cost of OPAQUE's
  Argon2id KSF (64 MiB × 3) per guess. An account with a secret key is not open to this (Secret key, below).
  Keep the two backups apart (`docs/ops/deploy.md`, Backups). `export_key` is
  never stored, sent or logged, and is wiped when a login or registration ends, however it ends.

- A password change or recovery elsewhere rewraps the account key; a device keeps opening with the
  **old** password until the next online unlock with the new one there, and an old copy always does, and with it the vault keys of that time. A password change
  doesn't rotate vault keys; rotating a vault's key (Settings → Vaults) does: the live records are
  re-encrypted under the new key and the server takes no new ciphertext under the old one, so an
  old copy's keys open only what existed before the rotation (history versions stay under the old
  key, and a device's copy of them stays readable).
- **Server copy of old wraps.** The server closes the replaced key set (old server wrap, old
  recovery wrap and verifier) and deletes it `KEY_SET_RETENTION_DAYS` (default 14) later, in the
  hourly purge (`purgeClosedKeySets`). Until then a database leak can still be opened with the old
  recovery key; the old password opens it only with the replaced OPAQUE record and the OPRF seed as well; database backups keep it as long as they
  are retained.
- **Password reset on the device** (ADR 0001 D10, amended 2026-10-23). The cached recovery wrap
  lets the recovery key open the account key without the server, as for a `local` profile. That
  adds no new secret: the recovery key could always take the account over through the server, and
  the server hands the same wrap to anyone who proves the key at `startRecovery`; without the key
  the cached wrap is as hard to open as the server's. Offline, the reset leaves a pending
  recovery on the device; whoever holds the account key can read its proof and finish the
  account's recovery on the server (new server password, every session revoked). That adds account
  takeover to someone who can already read every record; it never yields the recovery key. Online
  the server takes the reset before the device stores anything, so nothing is left pending. Until a
  pending reset reaches the server, other devices and the server still accept the old password, and
  this device never falls back to a server login with it.
- The device doesn't take the server's vault list on trust (`docs/architecture/vaults-and-sync.md`, vault list
  continuity): a lowered key version (a key a removed member still knows) or a moved personal vault is refused,
  and several vaults vanishing at once wait for the user. A device that never synced before (a new login) has no
  history to compare with, and one vault dropped at a time is indistinguishable from a removal.
- Signing out ends the server session and keeps the local data; only "Remove from device"
  deletes the database file (a file delete, not a secure erase).
- Unsynced changes exist only on the device until the outbox is pushed; removing the profile
  warns with their count.
- Deleting a record keeps it in the trash with its full history. "Delete for good" (purge) drops
  the history from this device, then from the server and each other device as they sync; a device
  that stays offline keeps its copy until it syncs, and rows deleted from SQLite / Postgres aren't
  securely erased (free pages, WAL, backups may still hold them).

## Secret key (ADR 0008)

An optional 130-bit key per account, made on the device and mixed into the OPAQUE password. It is never sent to the
server, which stores no flag for it, and error reports hold no message or input (below). Local vaults, the device's
password wrap, quick unlocks, the recovery key and encrypted exports don't use it. What opens what, on the server side
and between the two:

| Attacker has | Without a secret key | With a secret key |
| --- | --- | --- |
| Database only | no offline guessing | no offline guessing |
| Database and OPRF seed (host compromise, malicious operator) | offline guessing at the KSF's cost | no offline guessing |
| A device's profile database (copy, OS backup) | offline guessing against the device wrap | the same; on web and the extension the key is in it |
| Database, OPRF seed and the key (web or extension profile copy, setup code) | — | offline guessing at the KSF's cost |
| The emergency kit | the recovery key: a password reset | the same; the secret key alone opens nothing without the password |
| The kept OPAQUE password (memory of an unlocked device) | one HKDF per password guess | needs the key as well |

The right column holds for an account that had the key from registration. **Turning it on later** keeps the account
key: a database backup from before still holds the old OPAQUE record and server wrap, so with the OPRF seed the old
password can be guessed there, and the account key it opens opens today's records too.

It is not a second factor: it doesn't stop a phished password on a device that already holds the key. Losing both the
secret key and the recovery key leaves only the devices that hold the key able to sign in.

## A server that tampers with record history

Every version a push sends is sealed (ADR 0001 D11, amended 2026-11-16): its AAD binds the record,
vault, version, key version and state (live / deleted / moved / purged), so the server can't serve an
old ciphertext as a newer version (a password rolled back), copy content into a tombstone, or move it
to another slot; such a row doesn't open. A purge carries a seal of empty content, and a device takes a
pulled purge (which drops its copy of the history) only when that seal opens. Every pulled row opens as
sealed (the device knows it came from the server), so one can't pass for a draft. A device checks every
row the server sends, pulled or answering a push, before storing it, and ignores one that doesn't open
as sealed for the slot, key version and state it claims, or that rewrites a version it holds with other
ciphertext. A push answer must also be the change sent (same record and vault, at or below its version,
same content). What stays accepted:

- **Withholding.** Cursors and pages are the server's choice: it can leave out versions, whole records
  or a vault's latest changes, and a device can't tell. A version it withholds also can't be rolled
  back to by replay, only frozen at an older state.
- **Held-back vaults.** A row under a key version the device hasn't loaded is held back with its whole
  vault (cursor included) until the key arrives; a server claiming a key version that never comes
  only freezes that vault, a form of withholding. Vaults sorted after it in a page wait behind it.
- **Replayed retries.** A push answer may be an earlier sealed copy of the same content (a lost answer's
  retry); the device accepts it in a lower slot, which is the server's numbering anyway.

## Breach check (HIBP)

Opt-in per profile on each device (Pass Monitor → Breached passwords), off by default, in every
mode (a `local` profile too: HIBP is a third party, not our server). With it on, the open Pass
Monitor asks the HIBP range API (`api.pwnedpasswords.com`, the one third-party host in the web CSP's
`connect-src`; website icons go through our own host, below) about each login / Wi-Fi password without a result or
with one 30 days old.

- **What leaves the device:** the first 5 hex characters of each password's SHA-1, with
  `Add-Padding` so the response size doesn't tell how many suffixes matched. HIBP (and anything
  on the path that breaks TLS) sees the device's IP address, the prefixes and their timing: the
  set of prefixes from one IP narrows each password to one of ~hundreds of thousands of known
  hashes per prefix, but a password not in the corpus stays unknown.
- Our server sees nothing of it; the requests go straight from the client.
- Results are stored on the device only (never synced), per record version; turning the check off
  deletes them.

## Website icons (DuckDuckGo, through our host on the web)

Opt-in per device (Settings → General → Show website icons), off by default, in every mode. With it
on, each shown login asks for its first website's favicon from DuckDuckGo (`icons.duckduckgo.com/ip3/`).

- **What leaves the device:** the host name of each saved login that is rendered (list rows, detail,
  a website field once left, never while typing), with the device's IP address and timing.
- **Web:** the page is cross-origin isolated with COEP `require-corp` (OPFS storage needs it, and
  WebKit has no `credentialless`), which blocks DuckDuckGo's images (no CORP header). So the browser
  asks our web host (`/icons/<host>.ico`, `Caddyfile`), which fetches the icon from DuckDuckGo.
  **Our host (and its logs) sees which sites the user has logins for**, tied to the IP address and,
  for a signed-in user, to the session's timing. DuckDuckGo sees the host names from our server's IP,
  without the user's IP, cookies or referrer (stripped). The route forwards only a host name
  (DNS labels, `apps/web/src/lib/icon-proxy.ts`) to that one path: not an open proxy.
- **Mobile and desktop apps:** the device asks DuckDuckGo directly: DuckDuckGo (and anything on the
  path that breaks TLS) learns which sites the user has logins for; our server sees nothing of it.
- Off, no request is made.

## Error reports (our own server, opt-in)

Opt-in per device (Settings → Security on web, Settings → General on mobile), off by default (ADR 0003).

- **What leaves the device:** error ID, error type and code, stack frames (function, file name, line, column), app
  version, platform and OS version, and the route pattern (`/record/:id`). No message text, no record or form data,
  no user ID or email. The server refuses any other field (`errorReportSchema`).
- **When:** only errors that happen while the toggle is on are sent, and only while an account session is attached.
  One that happens without a session (a local vault, the unlock screen) waits on the device and is sent the next time
  an account session is attached. The request carries no session headers.
- **On the server:** the report is one log line without a request ID, and the request log leaves out the client
  address for this route. The per-IP limits hold the address in memory (and in Redis for the general rate limit). A
  proxy in front may still log it, and timing can correlate log lines.
- **On the device:** up to 10 unsent reports sit in the app's preferences, to view, copy or delete.
- **Native mobile crashes** are not covered: the stores' crash reports go to Apple / Google under the phone's system
  setting, not this toggle.
- The anonymous crash counter (`clientError.report`: kind, area, platform, version) is not behind this toggle.

## Two-factor (TOTP + backup codes)

Opt-in per account (Settings → Security). It gates the **server login** only: with it on, a correct
OPAQUE finish yields no session and no key material until `login.verifySecondFactor` gets a TOTP
code (±1 step, each step once) or an unused backup code. Someone with a phished / reused password
but no authenticator can't pull the account key's wrap or the vault ciphertext from the server.

- **Not a device lock.** A profile cached on the device still unlocks with the master password
  alone (offline-first, ADR 0001); the device copy is exactly as exposed as without two-factor.
  The code is asked only when the device talks to the server (sign-in, reconnect, fresh login).
- **No help against a compromised server or database**, and not phishing-resistant: a code typed
  into a fake page can be relayed live within its window.
- At rest the TOTP secret is encrypted under HKDF(`SERVER_DATA_KEY`, `totp-secret`); backup
  codes are stored as HMACs under HKDF(`SERVER_DATA_KEY`, `backup-code`). A database dump alone
  yields neither; with the server key, both.
- A wrong code counts against the account's login throttle (`loginlock:<emailHash>`); five burn the
  challenge. Recovery keeps two-factor on (a lost authenticator → backup code).
- Sessions created before two-factor was turned on stay valid until they end; turning it off or
  issuing new backup codes needs a fresh login that passed a code.
- Keeping this account's TOTP secret only inside this vault locks the user out once no device is
  signed in; the UI warns against it.

## Browser extension inline menu

The extension's content script runs in every http(s) frame and offers the logins for a focused login field in an
iframe of its own (`apps/extension/CLAUDE.md`, Inline menu). What a web page can see or do:

- **The extension is detectable once its UI shows, not by a probe.** The menu and the save prompt pages are the only
  web-accessible resources. Firefox serves them under the extension's random per-install origin
  (`moz-extension://<uuid>`); Chrome, whose extension id is fixed, only under a dynamic id it picks per browser
  session (`use_dynamic_url`, Chrome 130+), and refuses them under the fixed id. So a page can't fetch or frame a
  known URL to learn the extension is installed. Once the menu or the prompt opens, the page sees the iframe in its
  DOM (its `src` holds the session's dynamic URL and the token): in-page UI can't be hidden, for any manager.
  Bitwarden sets `use_dynamic_url` on its inline menu and notification pages too; Proton Pass and KeePassXC-Browser
  expose theirs under the fixed id.
- **Not the logins.** The list (titles, usernames, hosts; never a password) goes from the background to the menu
  iframe only, an extension origin the page can't read or script. The background picks it from the frame URL the
  browser reports for the content script, never from what the page or the content script says.
- **One login on a fill.** The page's frame gets a password only for the login the user clicked in the menu, for
  that frame's origin. One click fills only a login saved for the frame's exact origin in a frame of the top page's
  origin; a covering domain or any cross-origin frame (an embedded login of another site) needs a confirm.
- **Clickjacking is checked, not ruled out.** The iframe sits in the page's DOM, so the page can cover, fade or
  frame it itself to lure the clicks a fill needs (two for a confirm). A click counts only when (1) what it hits
  (the list, the confirm) was on screen for 500 ms (`MIN_VISIBLE_MS`), and on Chrome IntersectionObserver v2
  saw the menu visible and unobscured for as long; (2) it comes from the first menu frame that used the token
  (a copy of `menu/index.html#<token>` the page frames itself gets nothing once ours asked, and on Firefox the
  content script checks the iframe's frame id too); (3) the content script saw its iframe a child of the root,
  not hidden, faded, filtered, clipped or masked (nor the root) and not under a positioned later element or the
  top layer, for 500 ms without a break. Still possible: on Firefox, a cover the content script's heuristics
  miss (an element painted above the iframe some other way, or a fade shorter than its 50 ms samples made by a
  stylesheet rule, which touches neither the frame's nor the root's attributes); on Chrome, a copy the page
  framed itself whose request beat ours (a race the page can win), as long as the copy stays visible and
  unobscured to IntersectionObserver v2; and on both, a page that keeps the menu plainly visible for 500 ms and
  lures the click anyway (a decoy around it, a sudden layout move). Each fill is still only of a login offered
  for the page's own frame.
- `storage.session` keeps the frames that opened a menu (tab, frame id, URL; at most `MENU_FRAMES_LIMIT`) in memory
  until the browser closes.

## Browser extension save prompt

After a login form is submitted the content script sends the typed username and password to the background, which
offers to save or update it (`apps/extension/CLAUDE.md`, Save prompt):

- **A site's password waits in memory.** One pending login (origin, username, password) sits in `storage.session`,
  also while the vault is locked, until it is saved, dismissed, 5 min pass, the vault locks or the browser closes.
  Like the unlocked state it is memory only and not readable by content scripts; a memory dump of the browser
  process in that window yields it, locked or not.
- **The origin is the browser's word.** The background takes it from the frame the browser reports, never from the
  message; a page can only make the extension offer a login for its own origin. The in-page prompt opens only for a
  login submitted in a frame on the top page's site (an https frame in an http page is not), and only on a top page
  on the site of both that frame and that top page (the same host, or one covering the other; never http after
  https; the port is not compared): a tab that moved to another site within the 5 min gets no prompt and no token.
  A login submitted in a frame of another site gets no in-page prompt, only the popup's offer behind the badge, so
  a page that frames another site's login form can't clickjack its save or
  update. A sibling host (`app.example.com` after `login.example.com`) gets no prompt either: without the public
  suffix list it can't be told from a stranger on a shared hosting domain (`bob.github.io` after `alice.github.io`).
  An update is offered only for a login saved for exactly that origin with exactly that username, in a vault the user
  can write; a login captured without a username updates the origin's one writable login, or the user picks one of
  several; anything else is a new login. Nothing is written without the user's click in the prompt (an extension frame
  the page can't script) or the popup.
- **No password goes back.** The prompt and the popup get the host, the username and the matching login's title
  (or, for a choice, the titles and usernames of the origin's writable logins); a content script gets only the
  prompt's token.
- **What a page can do.** It can submit made-up credentials (only the user's own, trusted events count, but a page
  can lure a click) to put an offer on screen, replacing a waiting one; and see that a prompt appeared. A save
  counts only under the inline menu's clickjacking checks (500 ms on screen, IntersectionObserver v2 on Chrome,
  the token bound to the first prompt frame that asks, the top frame's content script check); what they leave
  open (see the inline menu) lets a page have its own login saved as new for its origin, or its own login updated.
  The top frame of every page asks the background once on load whether a prompt waits for its tab. A page on a
  domain covering or below the captured host (`example.com` for `login.example.com`) gets that login's prompt
  and can clickjack it; a site whose subdomains belong to different people (a hosting domain) is that case too.

## Browser extension passkey provider (create and sign-in)

A page's `navigator.credentials.create` can save a passkey in the vault instead of the OS dialog, and its
`navigator.credentials.get` can sign in with one (`apps/extension/CLAUDE.md`, Passkeys). A second content script runs
in the page's own JavaScript world (MAIN) to wrap the calls; it relays the request over `window.postMessage` to the
extension's content script, which frames an extension prompt. What a page can see or do:

- **The bridge is the page's.** The page-world wrapper runs among the page's scripts: the page can read, replace or
  undo it, and see every bridge message (the request it made itself, the ack, the response it gets anyway). So it
  gets no extension API, no token check and no vault data; it carries nothing the page doesn't already have. A page
  can send the content script requests of its own making: they count as its own `create` calls, nothing more.
- **Detectable, by design.** The wrapper is a Proxy of the browser's `create` under the same property descriptor, so
  its name, length and `call` look the browser's, but `Function.prototype.toString` of a Proxy reads
  `function () { [native code] }` without the name in Chrome, and the bridge's messages show once a request is made. A
  page can tell that some extension wraps WebAuthn (not which, before the prompt shows), or get an unwrapped
  `create` from a fresh `about:blank` frame, where the wrapper doesn't run: that only skips the provider. Patching
  `toString` too would itself be detectable and touches every function of the page; not done.
- **The origin and the rpId are the browser's word.** The background takes the frame's origin from the sender and
  serves only a frame of the top page's origin (cross-origin frames go to the browser, which enforces the
  `publickey-credentials-create` permissions policy), on https or http `localhost`. The rpId must be the host or a
  domain above it of at least two labels. Without the public suffix list a page on `a.co.uk` or `alice.github.io`
  can have a passkey saved for `co.uk` or `github.io`, which the browser would refuse: it is a credential of that
  page's own making, never one another site's request (which names its own rpId) would be offered: a sign-in lists
  only the passkeys of exactly the rpId asked for, never one of a domain above or below it (`passkeysFor`).
- **No key leaves the host.** The prompt gets the rpId and the account names; the content script and the page get the
  public key, the attestation (`none`, no AAGUID) and the credential id, after the record is saved. The private key
  (PKCS8) sits in the record, encrypted with the vault key like every record, and in the host's memory while it signs.
  A sign-in hands the page the assertion (authenticator data, client data, signature, user handle) only after the
  user chose the passkey in the prompt.
- **Clickjacking is checked, not ruled out,** with the inline menu's checks (500 ms on screen, IntersectionObserver v2
  on Chrome, the token bound to the first prompt frame, the requesting frame's content script check). What they leave
  open lets a page have a passkey of its own request saved for its own rpId. "Use browser passkey instead" and Cancel
  only need a trusted click: they lead to the browser's dialog or an error.
- **A sign-in tells the page whether the vault holds a passkey for its rpId,** before any consent: unlocked, without
  one the browser's own dialog opens at once; with one the extension's prompt is framed into the page, which can see
  the iframe. Locked, the prompt shows either way. Which passkeys and accounts the vault holds the page doesn't learn,
  only the one the user picks.
- **Exclusion leaks only after consent.** Whether the vault holds one of the page's `excludeCredentials` shows in the
  prompt; the page learns it (`InvalidStateError`) only when the user closes that prompt, as WebAuthn specifies.
- `storage.session` keeps the one pending request (frame, origin, rpId, the request's public fields) for at most
  10 min; it holds no secret.

## Browser extension unlock through the desktop app

The extension asks the running desktop app for the login bundle over native messaging, after a one-time pairing
(`docs/architecture/native-messaging.md`, `apps/extension/CLAUDE.md`, Desktop app unlock). What a local process
or another extension can and cannot do:

- **Start the host.** The browser starts it only for an extension its manifest lists, and the host checks the caller
  again, but the check trusts the browser's arguments: any process of the user can run the host with the right ones,
  or write the manifests (the app rewrites them at each start). That gives it the host's two messages, `ping` and the
  relay to the app, nothing more: the host holds no key and no vault.
- **Unlock without the key.** It cannot. The app answers `not_paired` for an unknown key and `bad_signature` for a
  request not signed by a paired key, and `locked` while no vault is open. It gets no bundle in either case.
- **Pair its own key.** It can send `pair_request` while the vault is open (at most one pairing at a time, 2
  minutes, which makes the user's sheet appear and can keep a real pairing `busy`). A pairing completes only when the
  user types the code into the app and passes Touch ID, and the code binds the key to the extension's commitment: a
  key other than the extension's matches with 1 in 10^6, once per pairing. A user who types a code they did not get
  from their own extension is the weak point.
- **Replay.** A recorded `unlock` request is useless: the counter must rise, the app stores it before it answers
  (also for `locked`), and the answer is sealed with the counter in its key derivation. A recorded answer opens
  only for the paired secret key.
- **Read stdout or the socket.** The host's stdout belongs to the browser (a pipe to its own child), the socket's
  answers go to the connecting process. A process that is neither cannot read them. The bundle is encrypted to the
  paired key, so even a process reading the pipe (a debugger, a process with the same user's rights) sees ciphertext.
  The host never logs a message body.
- **Another extension.** It cannot connect: the browser starts the host only for the listed ids (Chrome origins at
  build time, the gecko id built in) and the host checks them again. It cannot read the paired key either: IndexedDB
  is per extension origin, and the extension's content scripts get the page's origin, not the extension's.
- **A process running as the user** can read the extension's IndexedDB in the browser profile on disk, and with the key
  get the bundle while the vault is open. It can read the same bundle from `chrome.storage.session` memory only
  through the browser process. This is the same level as the stored login bundle of the desktop app.

### Residual risks for the human to decide

1. A process running as the user can read the pairing key (secret key and counter) from the extension's IndexedDB. With
   it, it signs unlock requests and opens the answer while the paired profile's vault is open in the app. It is not a
   non-extractable key: the same key must open the answer through its X25519 form (WebCrypto can't). Options: leave it
   (as the browser profile's other data), or wrap it with a key only a Touch ID match releases.
2. The bundle (account key + server session) sits in `chrome.storage.session` after a desktop unlock, as after a
   password unlock: in memory only, until the auto-lock, Lock or browser close. A dump of the browser process yields
   it.
3. The extension and the desktop app share one server session: the unlock hands the extension the app's own session.
   A stolen bundle is valid for the server session's life, whichever of the two it came from.
4. A `replay` answer (a restored browser profile whose counter is behind the app's) shows as `failed`. Each unlock
   attempt raises the stored counter by 1 and saves it before it sends, so the counter catches up after enough
   attempts, with no re-pairing. A `bad_signature` answer (a key the app does not accept) never recovers by itself:
   only Forget desktop pairing plus a new pairing fixes it. No automatic recovery, by design: it must not be a way
   around the counter.
5. Forgetting the pairing in the extension does not remove it from the app: the app keeps listing the key until it
   is revoked in Settings → Security, and the key then still unlocks for whoever holds its secret. Profile removal
   leaves the entry too.
6. A local process can start a pairing (above) and so show the user a sheet or hold the one slot busy: a denial of
   the feature, not of the vault. The user's attention to the typed code is the control.
7. The app's own copies of the answer's ephemeral secret inside curve25519-dalek's multiplication are not wiped.

## Device loss / theft scenarios

| Attacker has | Gets |
| --- | --- |
| Locked device, no OS unlock | Whatever OS disk encryption leaves (web: OPFS has no encryption of its own; mobile: data protection class, Keychain `THIS_DEVICE_ONLY`) |
| The database file (disk image, OS backup, browser profile copy) | Plaintext metadata above; offline Argon2id guessing against the master password |
| OS backup (iCloud / Finder / Android Auto Backup) | Same as the database file; Keychain/SecureStore items are excluded, so no login bundle. iOS backs up `Documents/SQLite` and the Keychain items are `*_THIS_DEVICE_ONLY`; on Android `apps/mobile/plugins/with-android-backup.js` (ADR 0001 D12) includes `files/SQLite/` and shared prefs but not the `SecureStore` prefs, sealed by a Keystore key that never leaves the device (it replaces expo-secure-store's own rules, `configureAndroidBackup: false`). Auto Backup skips the app entirely above 25 MB of data |
| Unlocked phone with the app's biometric | The vault (login bundle → account key); the logins with a password through autofill, even after a password change until the next unlock |
| Unlocked browser session (vault open) | The vault; an export additionally asks for the master password |
| Mac with the user's session open, desktop app quit while unlocked | The vault and the server session: starting the app restores the keychain bundle without a password. The screen lock, fast user switching, display sleep (with or without a screen lock) and sleep drop it and lock the vault, so a locked, switched-away or asleep Mac doesn't (the login keychain also locks with the session as macOS is set to). On sleep the shell reloads the webview before the Mac sleeps, so the page holding the keys is gone then, not only after wake; the reload frees the page, it does not zero the WebKit process's memory. The reload skips the page's lock steps: the shell clears the clipboard itself (whatever is on it, Lutrel's copy or not), and the server session is not ended on sleep (by decision: it expires on its own, so a stolen session token stays valid until then) |
| Browser with the extension unlocked (until the auto-lock or the browser closes) | The vault and a live server session through the extension, no password needed; a memory dump of the browser process yields the account key. The password typed into the popup passes through extension messaging (popup → background → offscreen document), in memory; so does a Touch ID unlock's or enrollment's WebAuthn PRF output (base64; it opens the account key), from the popup or its popout window to the vault host |
| Plain JSON / CSV export file | Everything in it, unencrypted (behind a warning, not counted as a backup) |
| Encrypted export file | Offline Argon2id guessing against the export password (independent of the master password) |
| Emergency kit (printed page or its PDF, with the email and server for an account) | The recovery key: a profile's vault with a copy of its database (a local one's, and since the offline reset a linked one's, whose recovery wrap is cached); an account's master password reset (`recovery.startRecovery`, needs only email + key) and with it the vault, unless two-factor stops the login after; with the server's database the recovery key opens the account key directly, no guessing. For an account with a secret key the kit holds that too (ADR 0008): the recovery reset above doesn't need it, but with the master password it is all a sign-in on a new device takes (two-factor aside), and with the server's data and the OPRF seed it allows password guessing again, at the KSF's cost. The PDF is built on the device and never uploaded; web leaves it in the downloads folder, mobile hands it to the print sheet as a data URI (no file written by the app; what the OS print service caches is outside its control) |

## Open items affecting the model

- Desktop Touch ID device login (ADR 0004): the device key exists in the page's memory for the moment it signs, so
  code running in the app's window after a Touch ID match can sign one device login per prompt, and the server can't
  tell the key from one held elsewhere (no attestation, no counter). A login needs its Ed25519 and its ML-DSA-65
  signature, so forging one takes breaking both; web and extension assertions stay classical (the authenticator's
  algorithm). A credential the OS invalidated stays on the
  server, unusable, until the Mac's session is revoked or the password changes.
- Web and extension biometric device login: no attestation is checked, so the server can't tell a platform
  authenticator from a software one or a synced passkey; JavaScript running on the app's origin can
  still trigger the prompt (see web served-code trust below). The extension origins are configured, not checked
  against the store: a wrong `EXTENSION_ORIGINS` entry lets that extension's assertions in (still only with the
  credential's private key and Touch ID).
- Argon2 parameters are chosen per device from fixed sets, down to a 64 MiB × 3 floor; the web
  (WASM Argon2) reaches the strong set on a laptop, but lands on the floor where the WASM can't run
  (pure-JS fallback). Each device makes its own wrap, so a slow one
  doesn't weaken the others' copies.
- Sharing (ADR 0001 D7): removing a member, a member leaving or declining marks the vault
  `keyRotationNeeded`; the removing device rotates at once, otherwise the next owner or manager
  online does. Until then the server takes puts under the old key; the removed member has no server
  access, so only a server leaking ciphertext to them exposes that window. History versions keep the
  old key, so a rotation protects what is written after it, not what was read before.
- Sealed vault keys and device names (ADR 0006): hybrid X-Wing (X25519 + ML-KEM-768), so a box the
  server or a backup keeps can't be opened later by breaking X25519 alone. The sender check stays
  X25519: a quantum attacker could forge a sender at the time of the attack (not later from a
  recording). The library (`@noble/post-quantum`, pinned) has no independent audit and doesn't
  claim constant-time execution; X-Wing is an Internet-Draft, pinned by its test vectors.
- Public keys come from the server. Each device pins the key it first used for another user
  (TOFU; the inviter's and invitee's after comparing fingerprints out of band) and refuses a
  different one later. A malicious server can still substitute keys on first contact if users
  don't compare fingerprints.
- A removed member knows the vault key from before the rotation and their own (pinned) private
  key, so together with a malicious server they could chain and seal a forged "rotated" key. A
  device only accepts a key update from a sender the server lists as an active owner or manager
  with the pinned key, and never from someone this device removed from that vault
  (`removedPeer:` marks). What stays open: a server that lies about the membership to devices that
  didn't do the removal themselves. Closing that needs a member-signed membership log.
- Web served-code trust: a compromised web host can ship code that exfiltrates keys after unlock.
  The build pins the app's code to `index.html` and `sw.js` (SRI on the entry tags, an SRI hash per
  precached file in the service worker, checked on install) and the release attaches `SHA256SUMS` of
  the whole build to the GitHub release (`pnpm --filter web verify:deployment <url> <sums>`). That detects a
  tampered deployment and makes a swap all or nothing, it doesn't prevent it: the host serves
  `index.html` and `sw.js` themselves, and nothing in the browser checks them against the release.
  Lazy chunks fetched before the service worker is installed (first visit) have no SRI. For
  high-value vaults prefer the mobile app (code signed by the store). Details: `web-served-code-trust.md`.
