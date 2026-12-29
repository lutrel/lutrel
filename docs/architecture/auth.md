# Authentication, sessions and account security

Cross-cutting flows (`packages/client`, `packages/store`, `apps/server`, web + mobile UI). Server request signing and the
router list are in `apps/server/CLAUDE.md`; the key hierarchy in the root `AGENTS.md`.

## OPAQUE

OPAQUE is `@cloudflare/opaque-ts` (P-384, Argon2id KSF from `@repo/crypto/services/opaque-ksf`, ADR 0002). It never
gets the password: every registration, login, password change and recovery passes
`deriveOpaquePassword(password, email, secretKey?)`
(HKDF, `opaqueInputFor` / `loginWithOpaquePassword` in `packages/client`). That buffer, not the password, is what
`secretsStore` keeps (`keepOpaquePassword`, wiped on lock) for the reconnect (and to get online for a pending web
biometric enrollment); it is never stored.

An account may have a secret key (ADR 0008): 130 random bits made on the device, shown as
`L1-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XX` (`packages/crypto/src/secret-key.ts`), mixed in by
`deriveOpaquePassword`. It is optional, and local vaults, the device's password wrap,
quick unlocks, the recovery key and encrypted exports don't use it. The server never gets it and stores no flag for it, so a wrong or missing key fails
like a wrong password or an unknown email: the client refuses the server's KE2 and sends no `finishLogin`. Without the
key, the server's data, OPRF seed and the right password don't open the account key
(`apps/server/test/integration/secret-key.int.test.ts`; `no-secret-leak.int.test.ts` checks that neither the key nor
the setup code reaches a request, Postgres, Redis, a log or an error report).

Every
password login of the client takes one (`signInToAccount` → `unlockByEmail` → `unlockLocal` → `loginUser`, the
reconnect's `connect`, the fresh logins `freshLogin`): the one given (the form's; `null` signs in without one), else
the profile's stored key (`chosenSecretKey`). The profile stores it through `ProfileStore.loadSecretKey` /
`saveSecretKey`: in the profile database (`key_material`, `secretKey`) on web and the extension, or a platform's
own `SecretKeyStorage` (desktop: the keychain, `apps/desktop/CLAUDE.md`, Secret keys in the keychain; mobile:
`expo-secure-store`, one item per profile, `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`, no biometric gate,
`@repo/store` `secret-keys.native.ts`). Removing the profile deletes it, a sign-out keeps it. The kept OPAQUE password keeps the key
it was derived with (`keepOpaquePassword`, `keptSecretKey`), so the reconnect's login uses that one. Only a checked
login changes the stored key (ADR 0008 D4, rule 1, `storeProvenSecretKey`): `useUnlock().unlock` and the
reconnect's `adoptSession` store the key the login used, `null` deletes it, a refused login changes nothing.
The web sign-in form (`LoginForm`, also in the desktop app) and the extension popup's sign-in have an optional
"Secret key" field (ADR 0008 D3; `@repo/client` `secret-key-input.ts`). For a profile that stores a key it shows it
masked, with "Type another" and "Sign in without a secret key"; the login uses what the form shows. A typed key is
checked on the device before anything is sent, and a refused login there always says "Email, password or secret key
is wrong", with a hint to enter the key when none was sent. Mobile's `SignInSheet` (not when it unlocks a profile
of the device) and `ReconnectSheet` have the same field. The popup asks the host whether the email's profile
stores one (`secretKeyStored`); the typed key goes to the host as text, the stored one never leaves it.

The desktop app's quick access panel reads the stored key but can't write or delete it (apps/desktop/CLAUDE.md, Secret
keys in the keychain): the server login of its password unlock goes out with the key.

Every base64 field a client sends must be canonical (`canonicalBase64` in `@repo/schema`, over the shared
`decodeCanonicalBase64` of `@repo/util` that also guards the signature header): OPAQUE messages, key sets, vault keys
and seals, vault meta, recovery, device login and the login salt. Anything else is a BAD_REQUEST. An encrypted export
file is held to the same rule on import (`exportEnvelopeSchema`), which refuses it.
The login's session key stays bytes up to `secretsStore.unlockSession` (`LoginSessionFn`, `deviceSessionKeyBytes`),
which derives the session secret from its base64 text as the server does (`deriveSessionSecret`) and wipes it. A login
whose session is attached only once checked holds it in a `HeldSession` (`packages/client`), whose `release` wipes the
key unless `attach` handed it over: password change (`freshLogin`), reconnect (`useConnectServer`), link
(`useLinkAccount`).

Every password is NFKC-normalised (`@repo/crypto` `normalizePassword`) before Argon2 and OPAQUE (register, login,
local vault, unlock, password change, rekey, recovery, reconnect, encrypted export), so a non-ASCII password typed
composed on one device and decomposed on another gives the same keys. There is no fallback to the password as typed:
no account predates it.

## Web biometric unlock and device login

Web biometric unlock (`useEnrollBiometric`, `biometricUnlock`): the WebAuthn PRF output wraps only the account key.
A linked profile also registers the credential's public key (`user.registerDeviceCredential`, fresh password login,
`device_credentials`; `biometricDeviceLogin` in the material), and the same prompt then signs a device login:
`login.startDeviceLogin` (nonce + the server's ephemeral X-Wing public key, `devicelogin:<attemptId>`, 5 min) → the
client encapsulates to that key (`encapsulateDeviceLogin`) before the prompt, so the WebAuthn challenge
`deviceLoginChallenge(nonce, serverPub, clientCiphertext)` covers the whole key exchange → `login.finishDeviceLogin`
with the ciphertext (assertion checked in `apps/server/src/auth/webauthn.ts`: origin in `webAuthnOrigins` and the rpId
hash it is configured with (never read from the client data), UP + UV, signature, growing counter; session key = HKDF of
the X-Wing secret, salted with the challenge, `deviceSessionKey`), then two-factor as for a password login. X-Wing is
X25519 + ML-KEM-768 (ADR 0004, amended); the assertion stays classical, its algorithm is the authenticator's. Such a
session is `passwordless`: never fresh auth and no reset of the password throttle. A credential stops logging in
`SESSION_MAX_AGE_MS` after its last password login (`passwordVerifiedAt`); `useLinkDeviceCredential` (unlocked tree) links it
to every session of the device (`user.linkDeviceCredential`, a password session also renews it, up to that session's login time, never backwards). Revoking a session deletes
its device's credential (`Session.deviceCredentialId`), revoke-others every other one, a password change / recovery all of
them; a credential the server refuses is forgotten on the device (`useDeviceLogin`), so enrollment is offered again.
`useBiometricUnlock` prepares the login before the click (Safari's gesture window); `useDeviceLogin.prepare` reuses a fresh
prepared login for the same credential (app-wide, a dropped one is kept `DROP_GRACE_MS` for a remount), so remounts and
retries don't start new ones. Per-IP limits (`apps/server/src/rate-limit.ts`, a minute, one bucket each):
`login.startDeviceLogin` / `login.finishDeviceLogin` 30 (they need a valid credential and a signature, no password
guesses), the other `login.*`, `register.*` and `recovery.*` calls 10, everything else 100. There is no automatic
reconnect after a biometric unlock (it needs the prompt): `useReconnect` reconnects through it when no OPAQUE password
is kept. Enrolling a linked profile with neither a session nor a kept password (after a biometric unlock that stayed
offline) fails with `BiometricEnrollOfflineError`: the UI asks for a password unlock first.
Browser extension: the same unlock and device login (apps/extension/CLAUDE.md, Biometric unlock). Its rpId is the web
app's host, so its assertions carry that host's rpId hash and a fixed extension origin: `chrome-extension://<extension
id>`, `moz-extension://<sha256 of the gecko id, each nibble a–p>`. The server takes them from `EXTENSION_ORIGINS`
(dev and store builds have other ids) with the rpId `EXTENSION_RP_ID` (default: the first `CORS_ORIGIN`'s host;
`parseWebAuthnOrigins`, `apps/server/src/util/allowed-origins.ts`); a web origin keeps its own host. They are not CORS
origins. The host starts the login when the popup asks for the prompt (`biometricPrompt` carries the challenge),
the popup signs it with the unlock's prompt, and the host finishes it after the unlock (`host/device-login.ts`):
its X-Wing secret and the session key never leave the host. Same rules as web (`passwordless`, two-factor, the
credential's `SESSION_MAX_AGE_MS` since the last password login, renewed by `useLinkDeviceCredential` in the host);
a code goes with the unlock as for a password unlock, none or a wrong one locks again.
Desktop app (`apps/desktop`, origin `tauri://localhost`): no WebAuthn (no rpId domain there), Touch ID instead (below).

### Desktop Touch ID unlock

The same enrollment and unlock UI (`BiometricEnrollPage` after an unlock, Settings → Security "Unlock with Touch ID",
the unlock card's "Unlock with Touch ID") on another `BiometricAuthenticator` (`@repo/client`
`setBiometricAuthenticator`, installed by `installDesktopShell`: `desktopTouchId` in `apps/web/src/lib/desktop-shell.ts`).
Enrolling makes a random 32-byte secret, hands it to the app's keychain (`biometric_enroll`: an item only Touch ID
opens, `kSecAccessControlBiometryCurrentSet`, apps/desktop/CLAUDE.md, Touch ID) and stores the account key wrapped with
it as the PRF output would be (`wrapAccountKeyWithPrf`; a random 32-byte credential id, no PRF salt) in the
profile database. Unlocking reads the secret behind the Touch ID prompt (`biometric_unlock`) and unwraps.

Device login (ADR 0004): the secret also derives the **device key**, an Ed25519 and an ML-DSA-65 key
(`desktopDeviceKey`, HKDF `lutrel/desktop-device-key/v2`, one seed each), never stored. A linked profile's enrollment
registers its public halves (Ed25519 ‖ ML-DSA-65, 1984 bytes) like a WebAuthn credential
(`user.registerDeviceCredential`, fresh password login, algorithm `DESKTOP_KEY_ALG`, -65538 in COSE's
private-use range), so it needs the server as on the web (`canEnrollBiometric`); an enrollment from before it (no
`biometricDeviceLogin`) is offered again, and one with the Ed25519-only key (-65537) is refused by the server like a
revoked one, so Touch ID is set up again after the next password unlock. The unlock's one prompt then also signs the
device login: `desktopTouchId` signs `desktopDeviceLoginMessage(challenge)` (`lutrel/desktop-device-login/v2` + the
`deviceLoginChallenge` of the web flow, so it covers the whole key exchange) with both keys and sends the two
signatures alone, no `authenticatorData` / `clientDataJSON`. The server (`verifyDeviceProof`,
`apps/server/src/auth/webauthn.ts`) takes only that form for a
`DESKTOP_KEY_ALG` credential, refuses it when either signature is missing or wrong
(`verifyDesktopDeviceLogin`), and takes only a full assertion for a WebAuthn one; there is no counter
(`signCount` stays 0).
Everything after is the web device login: session key from the X-Wing exchange, `passwordless` (never fresh auth),
two-factor, `SESSION_MAX_AGE_MS` since the last password login, `useLinkDeviceCredential`, so a linked profile is
`online` after a Touch ID unlock and syncs and streams without the password; `useReconnect` reconnects through the
prompt (`reconnectWithDevice`, through the installed `BiometricAuthenticator`). Revoking the Mac's session (Settings →
Devices & activity, on any device), revoke-others, a password change or recovery delete its credential: the next
device login is refused, `useDeviceLogin` forgets the enrollment, the vault opens `offline` and the password is next.

An item the OS dropped (the enrolled fingerprints changed) comes back `null`: the device key is gone with it, so the
server's credential can never sign again. `BiometricGoneError`, `useUnlock` forgets the enrollment
(`forgetQuickUnlock`, offered again after the next password unlock) and the card falls back to the password; a
cancelled or failed prompt keeps it. `forgetQuickUnlock` (Settings off, password change, recovery) and profile
removal also delete the keychain item (`BiometricAuthenticator.forget`); Settings off and profile removal, online,
also remove the server's credential (`user.removeDeviceCredential`).

The credential the server still holds after `BiometricGoneError` is noted per profile in the device preferences
(`staleDeviceCredentialKey`). The next online password unlock (`useUnlock`: `unlock`, or `unlockLocal` once its
background connect is `online`) removes it with `removeStaleDeviceCredential` and drops the note; an offline unlock
or a failed call leaves the note for the next one.

## Registration and login

Registration:

1. Client: `OpaqueClient.registerInit` → sends `registrationRequest` to server
2. Server: `opaqueServer.registerInit` → returns `registrationResponse`
3. Client: `registerFinish` → generates `registrationRecord` + key hierarchy: a new account key wrapped twice (the server KEK from the registration's `export_key`; the recovery KEK, made before step 1 for the remembered kit below; ADR 0007), the personal vault (`createVault`: client-generated `vaultId` + vault key wrapped by the account key) and the sharing keypair (`createUserKeyPair`: X-Wing + X25519, private key wrapped by the account key)
4. Server: stores `registrationRecord`, the key set, the keypair (`user_key_pairs`) and the personal vault (`vaults` + owner row in `vault_members`) in one transaction

Registration stores no key on the device: the login that follows makes the device's password wrap.

The kit is drawn and saved by the user **before** `registerNewUser` (`useRegistrationKit` on `useRecoveryKeyFirst`,
see Recovery): a new recovery key and, unless the user skips the preselected option (ADR 0008 D6, mobile
`SignUpSheet`), a new secret key the registration derives with. A refusal says the saved keys aren't in use (`registrationErrorMessage`).

The server answers a taken email like a new one (no enumeration), so an answered finish proves nothing: repeating a
sign-up whose reply was lost would leave a kit no account has. `useRegistration` therefore signs in silently right
after (`checkRegistration`, ends that session again) and is `done` only if the login works and the saved recovery key
opens the account's recovery wrap. A refused login (a second factor asked counts: a new account has none) or a
recovery key that doesn't open it says the keys just saved aren't in use and to sign in with the existing account
(`not_in_use`; the sheet drops the kit). No answer to the finish (`RegistrationUnconfirmedError`), or a check that
didn't complete, claims neither: it asks to try again with the same password (`unconfirmed`), as does a refused login
after an unanswered attempt with another password, which may have made the account.

A retry for the same email on the same screen reuses the saved kit; a changed choice draws a new one, except after an
unconfirmed attempt, which keeps its kit and choice (`mayHaveCreated`). Once `done`, the secret key goes with the
email to `SignInSheet` (`prefill`), which opens with it filled in; its login stores it (ADR 0008 D4 rule 1).

A restart forgets that attempt, so the device remembers its kit (`packages/client/src/account/sign-up-kit.ts`): before
the first request `useRegistration` writes the email and a SHA-256 of the new recovery wrap
(`recoveryWrapFingerprint`) to the device preferences (`signUpKitKey`), one per attempt with the same kit, as any
unanswered one may have made the account; a new kit for the email replaces them. A check that ended (`done`,
`not_in_use`) deletes the record. A password reset with the recovery key adds its own wrap's fingerprint to an existing
record before it is sent (`expectResetWrap`): its reply may be lost, and the reset's kit is then the account's. The
next login to that email that stores the account's recovery wrap (`StoreProvider`: `openAccountProfile`,
`saveAccount`) compares: a match deletes the record silently, a mismatch leaves only that finding, and the unlocked
app (mobile, `useSignUpKitNotice`) says that the kit isn't for this account and to keep the one that is: its first, or
the last to replace it in a reset or secret key change that went through (the newest saved kit may be from one that
didn't). Reading the notice deletes it. Records of other emails stay.

Web has no sign-up of its own (so no such record): it creates an account by linking a local vault, whose login already checks that the
account holds this vault's account key and keypair (`registerLocalVault`).

Login:

1. Client: normalizes the email (`normalizeEmail`, also enforced server-side by `emailSchema`), `OpaqueClient.authInit` → sends `startLoginRequest` (KE1)
2. Server: per-account throttle (`claimLoginAttempt`: one Lua script checks `loginlock:<emailHash>` and counts the start, so parallel starts can't all pass the check; every start counts, reset on success, once the session passed the second `isLoginRevoked` check below), `opaqueServer.authInit` → returns `loginResponse` (KE2) + `attemptId`, stores the `expected` auth result in Redis under `login:<attemptId>` (5 min, single-use, with its `startedAt`: a login started at or before `sessionepoch:<userId>` is refused at finish / second factor, `isLoginRevoked`; checked again once the session is stored, which a cut-off set in between ends with the same refusal, and a cut-off set after that finds the session in `usersessions:<userId>`). Unknown emails get a KE2 from a deterministic fake record (`auth/fake-record.ts`, built for known emails too so both take as long) — no enumeration
3. Client: `authFinish` → derives `sessionKey` and `export_key` (wiped once the server's wrap is opened, and on every failed or cancelled login, the second factor included), sends KE3 + `attemptId` + a random `authSalt`
4. Server: `opaqueServer.authFinish` → verifies, derives `authKey`. Two-factor on (`user_totp` row): no keys and no session yet, the
   challenge goes to Redis (`login2fa:<challengeId>`, 5 min, the derived `authKey` inside) and the answer is `{ secondFactorRequired, challengeId }`;
   `login.verifySecondFactor` takes a TOTP code (±1 step, step > `lastUsedStep`) or a backup code, each code claims a
   throttle attempt right before it is checked (`claimLoginAttempt`, a right one that ends in a session resets it;
   a device login's codes count
   on their own `loginthrottle:device:` / `loginlock:device:` keys, never the password throttle), `SECOND_FACTOR_MAX_ATTEMPTS` burn the challenge (`SECOND_FACTOR_INVALID` / `_EXPIRED`), then continues as below
   (session marked `secondFactor`). Otherwise it creates the session in Redis (24h sliding TTL, hard cap `SESSION_MAX_AGE_MS` = 30 days from `authenticatedAt`; indexed per user in `usersessions:<userId>`, a sorted set by last activity; `deviceName` from the client's `x-device-name` header, `ClientProvider`'s `deviceName`, sent with `finishLogin` and `finishDeviceLogin`; the desktop app sends the Mac's computer name, apps/desktop/CLAUDE.md, Device name), returns `sessionId` + the server's wrap of the account key (`serverKeyWrap`; a device login gets none, it has no `export_key`) + its recovery wrap (`recoveryKeys`, cached for an offline reset) + `vaultKeys` (one wrap per live vault membership) + the current `userKeyPair`
   Client: `loginUser`'s `onSecondFactor` prompt (`SecondFactorPrompt`, only called when challenged; `null` → `SecondFactorCancelledError`).
   Login forms pass their own (`useSecondFactorRequest`: web `LoginPage` inline step, mobile sheets); every other login (reconnect,
   `freshLogin`, linking a local vault (`registerLocalVault`)) uses `SecondFactorPromptProvider` (web `SecondFactorPromptRoot` dialog, which a vault lock cancels and which a login doesn't open once the vault was locked since it started (`promptSince`, `locked`); mobile has none, so a background reconnect
   gives `second_factor` and the user signs in again from Settings; its link sheet passes its own)
5. Client: `secretsStore.unlockSession()` derives `sessionSecret` and `authKey` from `sessionKey` via HKDF; the login has opened the server's wrap with `export_key` (`unwrapServerAccountKey`), `useUnlock().unlock` wraps that account key under the typed password for this device (`wrapGivenAccountKeyForPassword`: own salt and Argon2 params, KEK derived in a worker, never uploaded) and `unlockWithAccountKey` opens the vault keys and the keypair with it (`secretsStore.loadVaultKeys` / `loadUserKeyPair`, which checks the private key against the public key; a personal vault key or keypair that doesn't open fails the unlock, any other vault whose key doesn't open is skipped and its records stay hidden). All of it is cached in the account's profile database for offline unlock (`StoreProvider.openAccountProfile`: the profile of that `userId`, or a new one next to the others; never a wipe), but only once it is checked (`verifyServerKeyring`): the account key the server's wrap opened to must open the server's personal vault key and keypair and, for a known profile, the personal vault key stored there, so a broken or foreign server copy never replaces the only one an offline unlock has. A reconnect (`useConnectServer`) checks the server's keys against the unlocked account key the same way (`verifyReconnect`, `rejected` otherwise), and after a password login that the server's wrap opened to that same account key. The stored password wrap stays, unless the login's password is a new one: a typed password that doesn't open the stored wrap gets a new wrap made here, and the wrap this device made for a password change the server didn't confirm is taken with the OPAQUE password it was kept with (`keepOpaquePassword`, `keptPasswordKeys`). Either way the quick unlocks go first (`forgetQuickUnlock`), as they do when a login replaces the wrap of a profile already on the device (password changed elsewhere; until then the old password still opens the vault offline). It attaches the new session only once it is known to be this vault's account and the vault is still unlocked: attaching makes the mode `online`, which starts a sync, and a sync with another account's session would replace this vault's data. A key mismatch gives `rejected`, a lock meanwhile `cancelled`, any other failure `unreachable`. Signing in with the email of a profile on the device unlocks it locally like picking it (`useUnlock().unlockByEmail`). Memory only on web, except in the desktop app (below); mobile persists the session bundle per profile in Keychain/Keystore (restored behind the OS biometric prompt on launch, `useSessionRestore`, and after a lock by the welcome screen's `BiometricUnlockButton`, `useBiometricRestore`; `hasLoginBundle` reads a prompt-free marker)

## Session modes

Session modes (ADR 0001 D2, `SessionProvider`): unlocking never needs the server; server auth is attached
separately. `local` = a `local` profile, never talks to the server (no `authKey`, no sync). `online` = a `linked`
profile with server auth attached: signed requests, `SyncManager` enabled, SSE subscribed. `offline` = `linked`
without server auth (not attached yet, or a session that expired: `UNAUTHORIZED` only detaches). A session ended
on purpose (signed out from another device, password changed or recovered elsewhere) is refused with message
`SESSION_SIGNED_OUT` (`isSignedOut`) or a `signedOut` SSE event: the device locks like Sign out
(`StoreProvider.signedOut` → `onSignedOut`; web reloads and shows a note), its outbox stays. Web lock (`useLockVault`, `hooks/use-lock-vault.ts`; the idle lock and `$mod+L` are mounted once above the route
switch while unlocked, `app/VaultLock.tsx`, so every page locks) ends the server session best-effort
(`endServerSession`: aborted after `END_SERVER_SESSION_TIMEOUT_MS`; the page goes hidden + inert meanwhile) before the reload: the keys are memory-only, so nothing could reuse it; mobile lock keeps it
(the persisted bundle restores it). Losing the network does **not** change `mode`: it sets the separate `networkOffline` flag (`navigator.onLine`
/ `online`·`offline` events), which pauses sync and SSE; `summarizeSync` combines both. Writes go to the local
database + outbox in every mode; the `online` event (or attaching server auth) syncs.
Desktop app (`apps/desktop`): the same restore model without the biometric prompt. `installDesktopShell`
(`apps/web/src/lib/desktop-shell.ts`) hands `@repo/store` the OS keychain (`setLoginBundleStorage`, Tauri commands
`session_store` / `session_load` / `session_clear`, one keychain item holding the unlocked profile's bundle), so
`persistSession` saves it on unlock and `SessionRestore` (`useSessionRestore`) reopens the vault on start without the
password. Every lock drops the item before the reload, else the reload would restore it: `useLockVault` wipes the
keys first (so a `persistSession` during the logout, after a 401, saves nothing) and clears the item as its last step,
after any save already under way (`@repo/store` runs saves and clears in call order). The shell also clears it
before it dispatches `lutrel:desktop-lock` on screen lock, fast user switching, display sleep and window close, for a page
that never runs the lock; before the Mac sleeps it reloads the webview instead, so the keys leave memory before the sleep.
Only a quit while unlocked (or a restart of the Mac) leaves it for the next start. The quick access panel (a window and
page of its own, apps/desktop/CLAUDE.md, Quick access) restores the vault from the same item each time it opens, with
sync off, and its keys go with its window when it closes; every lock closes it (the shell's locks first, the page's
own lock when it drops the item). Unlocked in the panel (no item), it stores the item, and the main window, locked or
`offline`, reloads to restore it (`lutrel:desktop-session-stored`); opening the panel on an `offline` session stores
nothing, so it never reloads the main window.
Mobile: a restored session has no password in memory, so once it expires the vault stays unlocked `offline` until the
user signs in again in `ReconnectSheet` (only attaches server auth). Connects run one at a time (`useConnectServer`):
the automatic ones (unlock, `useAutoReconnect`) join one in flight, a typed password waits for it and logs in only if it
didn't get online. Mobile's welcome screen lists the device's profiles
(`ProfileList`: each a shortcut to its unlock, Remove all) from two profiles on; a single one is the Unlock button's.

Browser extension (`apps/extension`, a client of its own): the same providers run without a UI in Chrome's offscreen
document or Firefox's event page; the unlocked state (account key + server session) is kept in `chrome.storage.session`
only, so it survives the browser stopping the background, and locks after the web app's default auto-lock without popup
use and on browser close (`apps/extension/CLAUDE.md`, Vault host, unlock and lock). The desktop app can hand a paired
extension that same bundle while its vault is open (native messaging, `docs/architecture/native-messaging.md`,
Pairing and Unlock; the extension's side: `apps/extension/CLAUDE.md`, Desktop app unlock).

## Demo vault unlock

The unlock of a demo profile (`DemoUnlockCard`, on the unlock page and on `/demo`; `docs/architecture/local-vaults.md`)
has no password field, biometrics or recovery: **Continue demo** unlocks with `DEMO_PASSWORD`
(`useDemoVault().continueDemo`, a normal `unlockLocal`), **Start a new demo** replaces it with a fresh one. A demo
profile is never offered biometric enrollment.

## Recovery

Recovery (forgotten password, `auth/recovery-router.ts`):

Nothing commits a new recovery key before the user holds it (ADR 0008 rule 2): every reset, server or device, draws
the key first and shows it (`useRecoveryKeyFirst`); confirming it sends the request or writes the device. A retry for
the same email on the same screen reuses the saved key, since an unanswered attempt may have committed it. A refused
reset says the saved key isn't in use (`recoveryErrorMessage`). No answer from `finishRecovery`
(`RecoveryUnconfirmedError`) says to try the new password and keep both keys, and no later refusal on that screen says
otherwise. A server-side reset the device then fails to store says the new key holds, a refused retry too.

The secret key (ADR 0008 D7): an account's reset offers "New secret key", "No secret key" and, when the profile
stores one, "Keep this device's secret key" (then preselected, else "New"; a local vault gets no choice). The chosen
key is drawn or read (`useRecoverySecretKey`) before the kit, which holds it with the new recovery key; a retry with
the same email and choice reuses both, another choice draws a new kit. Once an attempt for the account ended
`unconfirmed` or `not_stored` (`savedKeysMayHold`), that kit may hold: the choice and the email are locked for the
rest of the screen, a later answer (throttled, refused) included, and every retry reuses it. Every path derives the
new OPAQUE password with
it. The email and key then go, in memory, to the sign-in that follows: `signInToAccount` in `RecoverPage`'s
`openVault`, or `AccountLoginPage` it falls back to (`sign-in-handoff.ts`, never the URL or history state), whose
form opens with them filled in. Mobile's `RecoverSheet` offers the same choices (`useRecoverySecretKeyChoice`), checks
the recovery key against the device's wrap before showing the kit, and fills `SignInSheet` (`prefill`), which signs in by
email even when the account's profile is here: an unlock sends no typed key. That login stores the key (ADR 0008 D4,
rule 1).

1. Client: parses the recovery key, derives `recoveryAuthKey = HKDF(recoveryKey, "recovery-auth")`, `registerInit` (OPAQUE password of the new one) → `recovery.startRecovery`
2. Server: checks `SHA-256(recoveryAuthKey)` against `keys.recoveryVerifier` (constant time; unknown email / wrong key both give the same `UNAUTHORIZED`), `registerInit` → returns `registrationResponse`, the recovery-wrapped account key and an `attemptId` (`recovery:<attemptId>`, 5 min, single-use, bound to the active `keySetId`)
3. Client: unwraps the **existing** account key with the recovery KEK, `registerFinish`, then wraps it for the server with the registration's `export_key` (`wrapAccountKeyForServer`) and makes the wrap + verifier of the **new**, already saved recovery key (`generateRecoveryKeys`; vault keys untouched; the device's password wrap comes with the next login) → `recovery.finishRecovery`
4. Server: in one transaction closes the key set, inserts the new one and replaces `users.registrationRecord` (`replaceKeySet`, also the password change's: record and server wrap never change apart, ADR 0007 D2); then `revokeUserSessions` (`sessionepoch:<userId>` — `getSession` rejects sessions authenticated before it; set first, in one MULTI with reading the session index, and retried, since it runs after the commit)
5. Client (`useRecovery().recover`): the device's linked profile of that account is now stale (its wrap needs the old password, its quick unlocks hold it), so it is removed and the next login starts clean. A profile with changes that never reached the server stays: only its quick unlocks go (`forgetQuickUnlock`), and the next login with the new password replaces the stale wrap (the stored one doesn't open, so the unlock goes through the server). Other profiles are left alone.

Local recovery (`local` profile, ADR 0001 D10): `useRecovery().recoverLocal` → `recoverLocalVault` unwraps the account key
with the recovery wrap kept on the device, wraps it under the new password and the new recovery key → `Vault.setLocalKeyMaterial` replaces both wraps
atomically; no server.
Linked profile on the device (D10 amended 2026-10-23, always local-first, online too): `useRecovery().recover` →
`recoverLinkedVault` with the recovery wrap cached from the last login → `Vault.setLinkedRecovery` (new password wrap, new
recovery wrap and a *pending recovery*: the old key's `recoveryAuthKey` + the new recovery wrap and verifier + the chosen secret key (or none), no password or server wrap, sealed under the account key,
`sealPendingRecovery`; a second reset keeps the first proof). Online it goes to the server before anything is stored
(`finishPendingRecovery`, which adds the server's wrap from its registration's `export_key`; refused: nothing changes, so a stale cached wrap can't diverge); offline or unreachable, the next
connect with the new password finishes it before the login (`useConnectServer`); throttled / unreachable keeps it, a refusal
drops it. While pending, its sealed key is the profile's: `unlockLocal` derives the kept OPAQUE password after the vault
opens, with that key (`pendingResetSecretKey`), and a connect with a typed password uses it too. When the server takes the
reset, the key is stored (`storeProvenSecretKey`) before the pending recovery is cleared. While pending, `unlockLocal`
never falls back to a server login (the old password must not undo it); a login's key set drops it. `summarizeSync` shows "Password reset waiting". A key the cached wrap doesn't open goes to the server when online;
an account without a cached wrap still needs the server (`offline`).
Web `RecoverPage` (`authPaths.recover` from the account login, `recoverActive` from the unlock card): key step
(`checkRecoveryKey(key, email?)`: unwrapped when the device has the wrap, else format only and the server checks it with
the new password), then the new password, the new key (`RecoveryKeyDialog`), the reset, then the vault opens with the new
password.
Mobile `RecoverSheet` ("Forgot password?"): a local vault's reset stays on the device, a linked profile on the device
resets there too (the server follows once online), any other account needs the server.

## Password change

Password change (ADR 0001 D10, `useChangePassword`, one hook for both modes): `local` → `changeLocalPassword`
(current password checked against the stored wrap, account key rewrapped on the device). `linked` → only `online`,
blocked otherwise: `changeAccountPassword` does a fresh OPAQUE login with the current password (for `freshAuthProcedure`),
`user.startPasswordChange` (new OPAQUE registration; the email must be the session user's) and `finishPasswordChange`
(attempt `passwordchange:<attemptId>` bound to the active `keySetId`; new key set: the server's wrap from the new registration's `export_key`, the recovery wrap carried over unless it sends a new one (`recoveryKeys`, Secret key in settings below);
new `registrationRecord`, `revokeUserSessions`; `replaceKeySet`), the device stores its own new password wrap, then the client logs in again with the new password (`useConnectServer`).
The fresh login, the new registration and the login after it use the profile's stored secret key (ADR 0008 D6): a
password change keeps the key.
Both modes drop the biometric enrollment (the server deletes its credential); recovery key and vault keys stay, and so
does the persisted mobile login (it holds the account key, not the password; `forgetQuickUnlock` `keepSession`).
`linked`: the persisted login is rewritten without the server session before the fresh login ends the current one
(`changeAccountPassword` `beforeLogin`; the fresh session is attached, not persisted), so a launch after a crash from
there on restores the vault `offline` instead of signing it out (`signedOut`); a refused change (wrong password,
failed, throttled, second factor) persists the attached session again; when attaching the fresh session fails, the
ended one is already detached (`freshLogin`), so the login persists without one. After the change the revoked session is
detached before the login with the new password, which persists its new session.

### When "Connect now" is refused

The sync card's **Connect now** (`SyncStatusCard`, `useReconnect`) has no form: it logs in with the kept OPAQUE password
and the key it was derived with, or through the biometric prompt. When that key is no longer the account's, another one
is typed in the sign-in form after locking the vault.

### Adding a device

A setup code (ADR 0008 D5, `@repo/client` `setup-code.ts`) is `lutrel-setup:1:<base64url of {email, secretKey}>`, the key
as shown (`L1-…`). No password, no server. A linked profile that stores a key offers Settings → Security → "Add a
device" (web `AddDeviceRow`, mobile `AddDeviceSheet`): the master password is checked against the device's wrap
(`useSetupCode`, offline too), then the QR code and the text show, with a Copy that follows the clipboard auto-clear.
Held in memory only, never offered as a file, dropped on close and on lock. An account without a key has no code.

Web, desktop and the extension popup take the text pasted into the sign-in form's email or secret key field, which fills
both; a cut-off code in the key field is named as one. Mobile's `SignInSheet` scans the QR code (`SetupCodeScanner`,
`expo-camera`) and takes the text pasted into the secret key field. `ReconnectSheet`, whose email is fixed, takes a pasted
code for that account only. Scanning or pasting only fills the form: the password is still typed.

### Secret key in settings

Settings → Security → Secret key (ADR 0008 D6; `useChangeSecretKey`, web `SecretKeySettings`, mobile `SecretKeySection`
and `SecretKeySheet`; `linked` and `online` only): "On" when the profile stores a key. Turning it on, rotating it ("New
secret key") and turning it off are each a password change with the same password (`changeAccountSecretKey`): the
password is checked against the device's wrap first, then on and rotate draw a new secret key and a new recovery key and
show the kit (`RecoveryKeyDialog`). Leaving the page during the check stops all three, turning it off included, and a
kit left unsaved is dropped with its keys wiped: nothing is sent either way. Only once the kit is saved
(rule 2) does the fresh login run, with the stored key, followed by `startPasswordChange` with the new key (or none)
and `finishPasswordChange` with the new recovery wrap + verifier (`recoveryKeys`; off sends none and keeps the
recovery key). The device's password wrap stays. As after a password change, every session is revoked, the quick unlocks
go, and the login after it uses the new key, which stores it (rule 1) and the key set's recovery wrap;
unreachable, the OPAQUE password is kept with the new key for `useAutoReconnect`. Refused (`PasswordChangeFailedError`,
throttled, two-factor; a refused fresh login counts as failed, the password having opened the device's wrap):
nothing changed, the dialog says the current kit still holds and the one just saved is void. Unanswered
(`PasswordChangeUnconfirmedError`): `confirmChange` connects with the new key (it went
through: the quick unlocks go); rejected, it reconnects with the stored one and says the change failed; unreachable,
"unconfirmed" (the quick unlocks go too: the server may have revoked the device credential they rely on). The new
verifier refuses a reset made elsewhere with the old recovery key (`finishPendingReset` there is refused). The shared
steps after the server's answer are `useLinkedChange`.

Argon2 floor rekey (`rekeyIfBelowFloor`, after a password unlock): on the device only, for every profile.

Closed key sets (password change, recovery) are kept `KEY_SET_RETENTION_DAYS` (default 14, the rollback window)
and then deleted by the hourly purge in `server.ts` (`purgeClosedKeySets`, `user/purge-key-sets.ts`): the old
recovery key still opens them, the old password only together with the replaced OPAQUE record and the OPRF seed. Nothing reads them: login, recovery,
password change and a pending recovery (checked against the active set's verifier) only use the active set.

## Email verification

Only on a server with a mailer (`SMTP_URL` + `MAIL_FROM`; `appConfig.emailVerification`; Mailpit in dev / E2E,
Stalwart in prod: `docs/ops/email.md`). Without one, `users.emailVerifiedAt` is set at registration and
nothing below applies (also for accounts left unverified when the mailer is turned off later). `finishRegistration` mails a 6-digit code (`apps/server/src/user/email-verification.ts`):
without awaiting the send (a duplicate email answers at once too). Only its HMAC (HKDF(server key, `emailCode`)) is in
Redis (`emailcode:<userId>`, 15 min, `EMAIL_CODE_MAX_ATTEMPTS` 5 wrong tries burn it, a new one replaces it);
`user.sendVerificationCode` sends another (once a minute, five an hour: TOO_MANY_REQUESTS), `user.verifyEmail({code})`
sets `emailVerifiedAt` (`email_code_invalid` / `email_code_expired`), `user.emailVerificationStatus` reads it.
`EMAIL_CODE_MAX_TOTAL_ATTEMPTS` (25) wrong tries across all of an account's codes end verification for it
(TOO_MANY_REQUESTS on verify and resend; the account is purged after 7 days and can register again). Every send also
counts against server-wide and per-recipient-domain hourly caps (`MAILS_PER_HOUR` 500, `MAILS_PER_DOMAIN_PER_HOUR` 50,
domain HMAC'd; `claimMailSend`); a refused send gives the account's resend cooldown back. Anyone registering can fill
them, which delays verification for others (`rate_limited_total{limiter="mail"}`). Only wrong guesses at a live code
count toward the total.
Until then the account is local-only: `verifiedProcedure` (record + vault routers, the SSE stream) answers FORBIDDEN
`email_unverified` (so vault create / rename / delete fail too, `vaultErrorMessage` says why), and neither
`user.publicKey` nor `vault.invite` finds it as a share target. `user.publicKey` is a `verifiedProcedure` mutation (the
email stays out of URLs and proxy logs); it and `vault.invite` share a cap of 60 lookups an hour per account
(`claimAccountLookup`), so the invite can't be used to enumerate past it. The invite UI says to wait or to verify
first (`sharingErrorMessage`). Login, password change, two-factor, recovery
and account deletion stay open. Invite sign-ups verify too. Accounts still unverified 7 days after registering are
deleted (hourly in `server.ts`, `purgeUnverifiedAccounts`, like `deleteAccount`): the vault stays on the device, and
signing in again finds no account.

Client: `SyncManager` `isPaused` → `SyncStatus.paused` (no retries, no sync on writes; the periodic sync still checks, so
a device picks up a verification made elsewhere; the SSE stream waits for the first round that goes through); the sync indicator says "Sync paused". `useEmailVerification` (status, `verify`,
`resend`; a verify, or the status found verified, syncs at once). Web: `VerifyEmailPrompt` (`components/VerifyEmailDialog.tsx`)
opens the dialog once per account and page load in the records and settings layouts; Settings → Account has "Verify email".
Mobile has no verify UI yet: an account made there syncs once verified on the web.

## Two-factor

Two-factor (TOTP + backup codes, opt-in; `useTwoFactor`, web Settings → Account `TwoFactorSettings` (a row of Sign-in), mobile `TwoFactorSection` /
`TwoFactorSheet`): `user.startTotpEnrollment` (fresh login; secret in Redis `totpenroll:<userId>` 10 min, returns `otpauth://` URI +
base32) → `confirmTotp({code})` (stores `user_totp` with the code's step used + 10 `user_backup_codes`, shown once);
`disableTotp` / `regenerateBackupCodes` need a fresh login that passed a code (session `secondFactor`). Secret encrypted
with HKDF(server key, `totp-secret`), backup codes HMAC'd with HKDF(server key, `backup-code`) (`apps/server/src/auth/two-factor.ts`).
Gates the server only: a cached profile still unlocks with the password. Recovery keeps it on; account deletion cascades.

## Account activity

A security log the account owner sees (`useAccountActivity`, `linked` + `online` only; web Settings → Devices & activity
`ActivitySettings`, mobile `ActivitySection`; labels in `packages/client/src/util/account-event-label.ts`). Server:
`account_events` (`apps/server/src/user/account-events.ts`), written best-effort after the action it records
(`recordAccountEvent`, never throws), read by `activity.list` (newest first, `ACCOUNT_EVENTS_PAGE_SIZE` per page, cursor
`before` = the last id). Events: `account_created`, `login` / `device_login` (flag `newDevice`: a device name the owner
hasn't signed in, registered or recovered from; only a hint, the name is the client's own `x-device-name` header),
`login_failed` (wrong password for an existing account, `finishLogin`), `second_factor_failed` (wrong code: the password
was right); both failures are written without awaiting, so the answer takes as long as for an unknown email, `password_changed`, `account_recovered`,
`email_verified`, two-factor on / off / new backup codes, biometric device credential added / removed, `session_revoked`
(the device is the one signed out), `other_sessions_revoked`, and the administrator's `account_disabled` /
`account_enabled` (`ADMIN_ACCOUNT_EVENT_TYPES`, no device; shown as "Administrator"). Each row holds only type, device name and time: no
IP, nothing secret. The device name is sealed to the user's current public key (`sealAnonymous`: X-Wing, no sender key,
`deviceKeyVersion`), so the server writes it but can't read it back, and a copy of Postgres doesn't show which
devices someone uses (`device_credentials` keeps no device name either; only a live Redis session holds it in clear); the client opens it in `useAccountActivity` (`secretsStore.openAccountEventDeviceName`; another
keypair version shows as an unknown device). `newDevice` compares `deviceNameHash` (`hashDeviceName`: HMAC under the
server key, scoped to the user). Type, time and the flag stay readable: pruning needs them, and the server sees them when
it records the event anyway (as it sees the device name then, and keeps it in the Redis session). Kept: the newest `ACCOUNT_EVENTS_MAX` (500) per user plus, counted apart since anyone who knows the
email can cause them, the newest `ACCOUNT_FAILURES_MAX` (50) failures; none older than a year. Counts are pruned on write (`pruneAccountEvents`, one statement): failures on every one, the
owner's events on about one in `ACCOUNT_EVENTS_PRUNE_EVERY` (10), so that log can briefly hold a few more; the age
limit is the hourly purge (`purgeExpiredAccountEvents`, `server.ts`);
account deletion cascades.

## Account deletion

Account deletion (`useDeleteAccount`, `linked` + `online` only; web Settings → Account): a fresh OPAQUE login
(`freshLogin`) then `user.deleteAccount` (`apps/server/src/user/delete-account.ts`), a hard delete in one transaction:
user row → cascades to key sets, keypair, memberships and every vault it owns (the personal one) with their
records. Shared vaults: nobody else active → deleted; the user is the only active owner of one others are in →
`PRECONDITION_FAILED` `sole_owner` (the vaults in `data.vaultIds`, `SoleOwnerCause` via the `errorFormatter`), nothing deleted; otherwise the user leaves (`keyRotationNeeded`, `ownerId`
handed to another owner) and their versions stay with `records.userId` null. Unaccepted invites they sent are dropped.
A vault key they sealed to a member after a rotation and that wasn't accepted yet can't be opened any more (its sender's
keypair is gone, so `keyUpdates` leaves it out); the rotation their leaving triggers seals a new one.
All sessions end; the client locks and removes the profile from the device.

## Disabled accounts

An administrator can disable an account from the server (`admin.ts users disable`, `apps/server/CLAUDE.md` Admin
CLI): `users.disabledAt` plus `userdisabled:<userId>` in Redis, then `revokeUserSessions`, so every device is signed
out (`SESSION_SIGNED_OUT`, record streams get `signedOut`) and locks. From then on login, device login, the second
factor and recovery are refused with FORBIDDEN `ACCOUNT_DISABLED`, but only after the password, device credential or
recovery key checked out: before that a disabled account answers like any other, so the refusal can't be used to find
accounts. A session that raced the disable is refused the same way on every protected call (`getSession` reads the
flag). Nothing else changes: vaults, shared vaults and records stay. `users enable` clears both; the devices sign in
again. The clients don't tell the refusal apart: a login shows it like wrong credentials (`LoginFinishFailedError`).

## Emergency kit

Emergency kit (`createEmergencyKit` / `useEmergencyKit`, `packages/client/src/account/emergency-kit.ts`): a one-page
PDF (pdf-lib, loaded on demand) with the email + server (an account; none for a local vault), a write-in field for the
master password and the recovery key (`recoveryKeyChunks`, the groups both dialogs show). Given an account's secret key
(`secretKey`, ADR 0008: registration, linking, recovery, turning it on or rotating it), the PDF and the dialogs hold
both keys, each with one line on what it
is for (`SECRET_KEY_PURPOSE`, `RECOVERY_KEY_PURPOSE`), and "I saved it" needs both copied or the kit; the dialog wipes
only the recovery key, the secret key belongs to its caller. Built on the device only, and
only where a recovery key is issued (`RecoveryKeyDialog`: register, local vault, restore, recovery, linking with a secret key, turning the secret key on or rotating it): it can't be made
later, the key isn't kept (so Settings → Account has no Emergency kit row). Web downloads it (counts as saved once handed over); mobile opens the print sheet (`expo-print`, data URI, the
dialog hidden meanwhile on iOS; the sheet also saves or shares the PDF), which counts only on iOS, where a cancelled print rejects (copying the key counts on both). The server is printed
as a full URL (web may be configured with a path, `/trpc`).
