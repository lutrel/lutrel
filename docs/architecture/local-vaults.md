# Local vaults, backup, import and linking

Local vaults (no server, ADR 0001 D2), durability, export / import, import from other managers, and linking a local
vault to an account. Code mostly in `packages/client` (hooks, `src/import/`) and `packages/store`.

## Local vault, durability, export and import

Local vault (no server, no account; ADR 0001 D2): `useCreateLocalVault` → `generateLocalKeyring` (the
registration's keyring with a password wrap in place of the server's) → the recovery key is shown and confirmed saved
(web "Not now", mobile `CreateLocalVaultSheet`, restore / import; ADR 0008 rule 2) → `finishLocalVault`:
`Vault.createLocalVault` stores a `local` profile, the password wrap, the recovery wrap + verifier (the verifier on
local profiles only), the personal vault and, with an account asked for, the sealed vault kit (below) atomically, in a
new profile database next to any others (optional display name). Until then nothing is written: a crash leaves no vault, a failed write makes the shown key worthless
and a retry draws another. A vault stored but not opened (`StoredVaultNotOpenedError`) is `unlock_failed`, never a
failed write: its key stays valid. Unlock is password-only (`unlockLocal`), Argon2 rekey happens on the device.
Where the databases live: web in OPFS (sqlocal, `createWebDriver`); the desktop app (`apps/desktop`) in SQLite
files of the app, `~/Library/Application Support/com.lutrel.pass.desktop/databases/<name>.db`, through its
`db_*` commands (`@repo/store` `createIpcDriver`, picked by `apps/web` `useProfileStore` when `isDesktopShell`),
so a vault survives a lock, a quit and a reload there (sqlocal could only keep it in memory on `tauri://`).
Durability (ADR 0001 D12): web asks `navigator.storage.persist()` on create (`StorageSettings` shows it);
a `local` profile gets a backup reminder (`useBackupReminder`, from the registry's `lastExportAt` —
`ProfileStore.markExported`). Mobile databases are in iCloud / Android Auto Backup
(`apps/mobile/plugins/with-android-backup.js`), SecureStore values are not.
Export (`useExport`, ADR 0001 D12 amended): encrypted backup (`ExportEnvelope`: Argon2id over an export
password + XChaCha20, `decryptExport` reads it back; moves `lastExportAt`) or plain JSON / CSV. Every format
re-checks the master password. CSV escapes formulas in every cell, credentials included (a shared-vault member's
`=HYPERLINK(…)` username): a leading `=`/`+`/`-`/`@`/tab/CR (after any `'`s) gets a `'`, which this app's own CSV
import takes off again (`unescapeFormula`); another manager importing the file keeps it. Web: Settings → Import & export (`BackupSettingsPage`): "Export backup"
(encrypted only, with a status pill from `lastExportAt`: "Never backed up" / "Backed up 3 days ago", amber while the
reminder is due) and "Export file" (JSON or CSV). Its Import card is a drop zone (`ImportDropZone`, `@repo/ui`
`useFileDrop`, only drags that carry a file) listing the supported apps (`IMPORT_APPS`, logos from Simple Icons, bundled);
a dropped or chosen file opens the Import dialog with it (`ImportDialog file`), unsupported files get the same how-to.
Once a file has opened, the dialog's options step names it and offers "Change file" (not while importing): back to the
picker, its records and import error dropped.
Import (`useImport`, `importExportData`): an encrypted backup or plain JSON (`readExportFile` /
`openExportEnvelope`) into the open profile, re-encrypted per target vault and written through
`RecordRepository.writeImport` (outbox, batches of `IMPORT_BATCH_SIZE`). A record keeps its id only in the vault
it came from; an id already there (live or deleted) → skip / overwrite (new version, revives a deleted one; unchanged
content writes nothing) / keep both. A file record without the structure a decrypted payload must have
(`hasRecordStructure`: title a string, arrays arrays, …) is skipped and counted, never the whole file. Restore or import (`useRestoreBackup`, web `/restore`; the file opened by
`useOpenImportFile`): a backup or another manager's export (below) into a new local vault under a new master password,
every record into its personal vault, all with new ids (a restored vault can be linked next to an account that still holds the originals). A backup's records remember the file id in their encrypted payload (`importedFrom`, `trackOrigin`): importing the file again, or a copy exported from them, matches on it (skip / overwrite / keep both), edited or not; found in memory by decrypting the target vault, nothing is hashed or stored beside the ciphertext. Mobile has no export / import UI yet.
Import from other managers (`packages/client/src/import/`, same web Import dialog): `readImportFile` detects by content
(Chrome / Edge, Firefox, Safari CSV; Bitwarden JSON / CSV, CSV by its `login_uri` column; 1Password 1PUX via `fflate`, or
1Password 8 CSV by its `archived` column, checked before Safari's; KeePass XML via an injectable
`ParseXml`, web `DOMParser`; this app's own CSV export by its `vault,type,title` header, `own-csv.ts`: no ids, so all
new records in the one picked vault, the `vault` column dropped, custom fields come back as text) and refuses known-but-unsupported files with a how-to (`UnsupportedImportFileError`).
A KeePass database (KDBX 3.1 / 4) comes back as `kind: "kdbx"`: `openKeePassDatabase` (password + optional key file)
decrypts it on the device (`@repo/crypto` `openKdbx`, own reader on @noble: AES-KDF via WebCrypto, Argon2d / id through
`argon2WorkerService`; no Twofish) to its inner XML, then `importKeePassXml`. The header's KDF cost and the inflated size
are capped (`KDBX_LIMITS`, wider than our own wraps' `argonParamsSchema`), and a 3.1 header is checked against the XML's
`HeaderHash` when it has one. Fixtures: `packages/crypto/test/fixtures/kdbx`.
Each parser fills a `ForeignImportBuilder` → an `ExportData` of one vault, imported with `keep-both` into the picked
vault (every record new). Folders → tags, extra fields → custom fields, history / passkeys / attachments dropped and
counted in the report. App ids and other `scheme://` addresses stay websites (`parseWebsite` in `@repo/util`:
`web` / `app` / `uri`; only `web` is linked, favicon'd or matched by host). A failed batch throws `ImportStoppedError` (`written` / `total`).

## Demo vault (web `/demo`)

Every web build has the demo at `/demo` (`authPaths.demo`, `DemoPage`; the landing page links there, the welcome
offers **Try the demo**). Without a demo profile on the device it starts one right away: `useDemoVault().startDemo`
creates a `local` profile marked `demo` in the registry (`ProfileEntry.demo`, `ProfileStore.create`'s `demo`), named
"Demo vault", under the public `DEMO_PASSWORD` (Argon2 still runs), wipes its recovery key, unlocks with the account key
in memory and fills it with `demoSeed()` (`@repo/schema`: example records over `SEED_VAULTS` with favorites, password
history and trash; `packages/db/devSeed.ts` seeds the same) through `seedDemoVault`: the extra vaults,
then every version dated back (`RecordRepository.writeImport` / `delete` take an `at`, `Vault.writeLocalChanges` a
`now`). With one, it selects it and shows its unlock (`DemoUnlockCard`, `docs/architecture/auth.md`).
A new demo replaces the device's old one (removed once the new one is active). A demo profile never links:
`useLinkAccount` refuses it (`demo`); local profiles never sync anyway. Its sync summary is "Demo (local only)"
(`summarizeSync`'s `demo`, `DEMO_VAULT_NOTICE`); Settings → Account and the phone's account sheet show the notice and
offer no account or password change. Everything else (import, export, other vaults next to it) works as for any local
vault.

## Linking a local vault to an account

Linking a local vault to an account (ADR 0001 D9, `useLinkAccount`): password checked locally →
`registerLocalVault` registers the vault's **own** keyring (`localVaultKeyring`: recovery wrap, verifier,
keypair, every vault via `finishRegistration`'s `vaults`; nothing re-encrypted, recovery key stays valid)
with a server wrap of its account key made from the registration's `export_key` (the password wrap stays on the
device, ADR 0007) and logs in; the account must hold the vault's public key and its wrap open to the vault's account key. Then `saveAccount` makes the profile `linked`
(keeps the login's recovery wrap, drops the verifier) **before** `linkServer` goes online: the first sync pushes the outbox,
which already holds every local version, so the upload resumes by itself. Repeating a half-done link is safe.
If the account exists already with two-factor on, that login asks for the code (web: the `SecondFactorPromptRoot` dialog
over the link step, mobile: in `CreateAccountSheet`). A closed or expired prompt links nothing and says so
(`second_factor`), also when the repeated registration was refused; the next try asks again. A lock closes the web
dialog, or keeps it from opening. A refused registration is only reported (`registration_failed`) once the login is refused too: a login or code
check that doesn't get through says the account may exist (`registration_unconfirmed`).
Web "Create a vault" with an account shows the new vault's recovery key **before** anything is written
(`useCreateVault`, ADR 0008 rule 2): once it is confirmed saved the vault is stored and opened (`finishLocalVault`),
then linked. So neither a crash nor a lost reply can leave a vault or account whose key was never seen. A vault that
didn't open is not linked. A failed link says what the key opens.

**With a secret key** (ADR 0008 D4 Linking, D6): the link step offers one, preselected (`SecretKeyOption`, web
`CreateAccountDialog` and "Create a vault"'s email step, mobile `CreateAccountSheet`; one click skips it). `linkAccount(…, "new")` checks the
password, then draws the key and a **new recovery key** and shows their kit (`kit` / `onKitSaved`) before anything
else. "Create a vault" puts the key in the vault's own kit instead (`linkAccount(…, key)`, the creation's recovery
key, never shown before). Then one transaction writes the **pending link** (`Vault.setPendingLink`, local profiles only:
the account's normalized email, the key and the account's recovery wrap + verifier, sealed under the account key, AAD
`lutrel/pending-link/v1`, `account/pending-link.ts`) next to the creation's recovery wrap, which stays. The registration
uploads the pending link's recovery wrap and derives with its key, and so does the login. Only after the login is
checked does `saveAccount` take the key (`secretKey` option: in the same transaction on web and the extension, the
platform's store first on desktop and mobile), replace the recovery wrap with the server's and drop the pending link.
While the entered email is the pending link's, the link step offers no choice and uses it (`pendingLinkFor(email)`), so
a retry after a refusal or an unanswered registration never draws other keys, also after a restart. Refused, the
creation's recovery wrap still opens with the earlier key (`PENDING_LINK_FAILED_NOTE`; while it holds a new recovery
key, `pendingNewKit`, a failure says the earlier key opens only this vault, `linkAccountErrorMessage`;
`linkFailureMessage` adds the note); linked with a new recovery key, the dialog and "Create a vault" say the earlier kit
is void (`linkedNote`). A local recovery (`setLocalKeyMaterial`) drops the pending link in its transaction. Linking
without a key writes no pending link.

**Another email after a failed link** (taken, an invite for another one, a typo) never gets the pending link's secret
key or new recovery key. The link step offers the choice again. With a key, `linkAccount` draws a new secret key and
recovery key and shows a kit naming the new email, which says of every kit saved for another email, the vault's own
included, that it isn't for this account (`LinkKit.otherEmails`, `linkKitDescription`). Only once it is saved does its
pending link replace the old one, before the first request. Without a key, the link uses the vault's own recovery key;
the old pending link stays until the link succeeds. "Create a vault" passes the key of the vault's own kit only for that kit's email, `"new"` for
another. There the vault's own recovery key is the one printed on the first email's kit, so a link of another email
without a key shares it with the first account if that one was created unseen (never the secret key). That kit then
prints the wrong email for an account its recovery key opens: once linked, `useCreateVault`'s `linkedNote` names both
emails and says to write the new one on it (and to cross out a secret key it holds); no new kit is made.
When a link ends on the vault's own recovery key after a new kit was saved, for another email or for the same one (its
pending link couldn't be written, or another email's replaced it), the note says which kit holds: "Create a vault", back on
the first kit's email, that the first kit does; Settings, that the other kits aren't for this account and the vault's
original one holds. With two kits naming the old email (the vault's, and one drawn by a
retry with a secret key), a link of another email says that the first one holds (`outdatedVaultKitNotes`). Every kit
drawn while the form stays open is named (`unusedKitNotes`), not only the last.

**The vault kit.** "Create a vault" with an account stores what the kit says (the normalized email, and whether it
holds a secret key) in the transaction that creates the vault (`vaultKit` in `key_material`, sealed under the account
key, AAD `lutrel/vault-kit/v1`), so a later link from Settings, on any platform, says the same as "Create a vault" also
after the page is left and without a secret key. The successful link drops it (`saveAccount`), and so does a local
recovery, which voids that kit. The emails of other saved kits are held in memory or read from the pending link.
Known gap: if the first account A was created unseen (its reply was lost) and the user saved B's kit, A's keys are no
longer on the device, so going back to A is refused. The way out is recovering A on the server with its kit, choosing
this vault's password and no secret key, then linking again.

A link without a key whose registration committed but lost its reply can be retried with either choice. With a key, the
login with it is refused, so `registerLocalVault` tries once without (only after a refusal, not after throttling or a
network error). If that opens this vault's account (same account key and keypair), it turns the key on there within
that login's session (`changeKeysInLoginSession`: a password change with the same password, the pending link's key and
recovery wrap), and only then does the profile become linked. That session is never attached over another one or after
a lock since the link started.

The server ends **every** session with a password change, the one that made it included, and `changeKeysInLoginSession`
cannot keep it. So after either key change here (and the recovery wrap one below) `registerLocalVault` logs in again,
with the key the account now has, and resolves that login's session once it opens the same account and vault key; that
is the session the profile attaches. With two-factor on it asks for a code again, saying why and that it must be a new
one (`promptAgain`, `LINK_SECOND_CODE_NOTE`): the server takes no code twice. A closed prompt, a failed login or a
lock in between (which ends that login) adopts nothing (`unfinished`, `LinkLoginAgainError`); linking again finds the
keys as they should be and finishes with one login.

A failed or unanswered change leaves the pending link (`unfinished`); the next retry
finds the key on, or turns it on again. A local recovery drops the pending link. The next link logs in to
the account only if the local password is still the account's. A local recovery usually sets another one (the account
keeps the old one, `LinkRejectedError`): then recover the account on the server first, choosing no secret key and the
local vault's password (ADR 0008 D4 Linking, also when the password changed).

**The account's recovery wrap is the vault's before the profile is linked.** When the login returns another wrap than
the one being linked (the vault's, or the pending link's; a local recovery that kept the password, or the server
recovery above), `registerLocalVault` replaces the account's wrap and verifier with the vault's in that login's session
(`changeKeysInLoginSession`, keeping the secret key the login used, or none), then logs in again as above. The vault's
recovery key then holds on the device and for the account; any other recovery key, from a server recovery or another
device, stops working. After such a link without a new kit, web and mobile say so (`replacedRecovery`,
`LINK_REPLACED_RECOVERY_NOTE`; with a new kit the "earlier kit is void" note covers it). Both changes in the login's
session (this one and turning the key on) are a password change, so the account's other sessions and device logins are
revoked, and the note says those devices have to sign in again (`changedKeys`). Equal wraps send nothing. A failed or
unanswered change links nothing and keeps the device's wrap (`unfinished`); the next link finishes it. A retry after a
change whose reply was lost sees equal wraps and shows no note, so the `unfinished` message says both too. After a
change that went through but whose profile save failed (`failed`), a retry from the same form still shows the note.
