# ADR 0008 — Optional secret key, mixed into the OPAQUE password

- **Status:** Accepted
- **Date:** 2026-12-19
- **Tracking:** PB-210 (builds on ADR 0002 and ADR 0007)

## Context

The master password is the weakest part of the key hierarchy, and only 8 characters are enforced. Since ADR 0007 the
server holds two things that depend on it: the OPAQUE registration record and the account key wrapped with a key from
OPAQUE's `export_key`. Neither can be guessed against with the database alone, because both need the OPRF output, and
with it `OPAQUE_OPRF_SEED`. With the database and the seed together (a host compromise, backups of both in one place,
or a malicious operator), every guess costs one run of OPAQUE's Argon2id KSF (64 MiB, 3 passes, ADR 0002 D2). A weak
password falls to that.

1Password closes this with a secret key: a random key made on the device at sign-up and mixed into what the password
derives. The server never sees it, so its data plus any number of password guesses open nothing.

Decided by the human before this ADR (PB-210):

- The secret key is **optional** per account.
- **Local vaults don't use it.** A device copy holds the key too, so it would add little there. It can be turned on
  when the vault is linked to an account, or later in the settings.
- **The recovery key stays a separate key.** Both are in the emergency kit. The recovery key alone recovers the
  account, and a new secret key can then be issued.
- **Encrypted exports don't use it.**

This ADR proposes the rest. PB-208 (P-384) and PB-217 (`export_key`, ADR 0007) are done; the design is against the
current code.

## Decision

### D1 — One mixing point: the OPAQUE password

Every OPAQUE call (registration, login, password change, recovery, linking) gets `deriveOpaquePassword`. An account
with a secret key gets a second HKDF over that value and the key:

```
p = HKDF(NFKC(password), salt = normalizedEmail, info = "lutrel/opaque-password/v1")       (as today)
opaquePassword = p                                                                          (no secret key)
opaquePassword = HKDF(p ‖ secretKey, salt = normalizedEmail, info = "lutrel/opaque-password/secret-key/v1")
```

- **It covers both server-side targets.** The OPRF, the KSF, the envelope and so `export_key` all follow from the
  OPAQUE password, and the server's account key wrap is `HKDF(export_key)` (ADR 0007 D1). Whoever lacks the
  secret key can test password guesses against neither the record nor the wrap, OPRF seed or not. A second HKDF on
  `export_key` would add nothing: anyone who can compute `export_key` already had the key.
- **Before OPAQUE's Argon2id, not after it.** The KSF runs inside OPAQUE on the OPRF output, so the input has to be
  fixed before it. Placing the key before Argon2id makes no difference here. The KSF slows down password guessing,
  and with a 130-bit key in the input there is nothing left to guess. Without a key, the KSF still protects as today.
- **The account is bound in.** The normalised email is the salt of both steps, as today. Email changes don't exist.
  Adding them later means a new registration anyway, because the first step already binds the email.
- **The device's password wrap doesn't change** (Argon2id of the password, never uploaded, ADR 0007). It must open
  offline with what the device has. The key is stored on the device (D4), so it would protect a device copy only
  where it is kept apart from the profile database (rejected below).
- **No format break.** An account without a secret key derives exactly what it does today. The server needs no
  change to tell the two kinds apart, and it can't.

### D2 — The key and its format

- 130 random bits, made by the client with `crypto.getRandomValues`: 26 characters of Crockford base32 (`0-9`,
  `A-Z` without `I L O U`). A 27th character checks typing: Luhn mod 32 over the 26 (the Luhn mod N
  algorithm with N = 32 on the Crockford values), which catches every single wrong character and nearly every swap
  of two neighbouring ones, and stays within the alphabet.
- Shown with a version prefix, in groups: `L1-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XX`. The prefix names the format, so a
  later one can be told apart. With the groups it also looks unlike the recovery key (base64 in four groups).
- `secretKey` in D1 is the ASCII of the canonical form: `L1` and the 26 characters, without the check character.
  Parsing ignores dashes, spaces and case, and reads `O` as `0` and `I` / `L` as `1`.
- The check runs on the device only. A typo fails as "not a valid secret key" before anything is sent, so the
  server learns nothing from it. A recovery key typed into the field is recognised by its format and named.
- The key is never sent to the server and never logged: not in a request, an error report (ADR 0003), a crash
  breadcrumb or a debug log. In memory it is wiped once the OPAQUE password is derived, like the password bytes.

### D3 — Login on a new device, and what an attacker sees

The server stores no flag that says whether an account has a secret key. It sees an OPAQUE record either way, and
turning the key on, off or rotating it looks like a password change to it (D6).

- **A new device doesn't ask the server.** The sign-in form has an optional "Secret key" field (paste, type, or
  scan the setup code, D5) under the password. Without it the client derives the OPAQUE password without a key.
- **One answer for every failure.** An unknown email (fake record, `auth/fake-record.ts`), a wrong password, a
  wrong secret key and a missing one all fail on the device at KE2: `client.authFinish` refuses the server's
  KE2, so no KE3 is sent and `finishLogin` never runs (`packages/client/src/login.ts`). The server sees the same
  `startLogin`, which has already counted the attempt (`claimLoginAttempt`), and nothing after it. The client
  shows one message, "Email, password or secret key is wrong". When the field was empty it adds "If your
  account uses a secret key, enter it". That hint comes from the client and is the same for every email.
- So the login leaks neither whether an account exists nor whether it uses a key. A flag would also tell an
  attacker which accounts are worth guessing against (rejected below).
- **Cost:** a user who forgets the field uses up a throttle attempt (`claimLoginAttempt`) and has to try again.

### D4 — Where each platform keeps it

The key lives per profile, next to what it belongs to. It is read without a prompt, because it is only used when the
user has just typed the password, or in an unlocked vault.

| Platform | Stored in | Storage cleared, backup restored |
| --- | --- | --- |
| Web | the profile database (`key_material`, `secretKey`), in OPFS next to the device's password wrap | Clearing site data or eviction removes the profile with it, never one without the other. The device is then new: email, password and secret key (or the setup code) |
| Browser extension | the same, in the extension's own profile database | as web |
| Desktop (macOS), data protection keychain usable (signed release builds) | a data protection keychain item per profile (service `com.lutrel.pass.desktop.secret-key`, `WhenUnlockedThisDeviceOnly`, no biometry), not in the profile files | Time Machine has the profile database but not the item: the next online sign-in asks for the key once |
| Desktop, data protection keychain not usable (unsigned and most dev builds) | an item in the ordinary login keychain (`keyring`, service `com.lutrel.pass.desktop`, account `secret-key:<profileId>`), as the session item | Time Machine backs it up, encrypted under the login keychain's password |
| Mobile | `expo-secure-store`, one item per profile, `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`, no biometric gate | OS backups exclude it: a restored phone asks for the key once at the next online sign-in |

- **Web and extension** keep it in the profile database because that is the only store that lives and dies with the
  profile. `localStorage` or a second IndexedDB can be cleared apart from OPFS and leave a profile without its key.
  The profile already holds everything a device copy exposes (threat-model inputs), so the key there exposes only
  itself, and only together with the server's data does it matter.
- **Mobile** keeps it in SecureStore with `THIS_DEVICE_ONLY`, next to its login bundles. **Desktop** keeps it in a
  data protection keychain item like the Touch ID secret (`touch_id.rs`), so a Time Machine backup doesn't hold it.
  That keychain opens only to an app whose embedded provisioning profile allows its application identifier
  (`apps/desktop/CLAUDE.md`, Signing). The three keychain commands pick the store by one probe: writing and deleting
  a throwaway data protection item, the part of `biometric_available` that doesn't need Touch ID (a Mac without
  Touch ID still gets the data protection item). When the probe fails, the item goes to the ordinary login keychain,
  where the session item already is, and is backed up with it. A missing item never blocks an offline unlock (D1).
- Removing the profile deletes the key. A sign-out keeps it, as it keeps the profile.

**Which key a login uses.** An OPAQUE password is derived with one key or none, and the device keeps that choice
next to it in memory for as long as it keeps the OPAQUE password (`keepOpaquePassword` takes both, the reconnect gets
both back). The key comes from exactly one of four places:

- **The form.** Every form that runs a password login shows the field: web `LoginForm` (`LoginPage`,
  `AccountLoginPage`), the extension's login in `VaultHost`, mobile `SignInSheet` and `ReconnectSheet`, and the
  desktop app through the web forms (web's "Connect now" has no form: it uses the kept OPAQUE password). A profile
  that stores a key shows it there as "Stored secret key" (masked) with two actions: type another, or "Sign in
  without a secret key". The login
  uses exactly what the form shows. `signInToAccount` takes the key with the email and password and passes it
  through `unlockByEmail` to `unlockLocal` and to `loginUser`. The key a recovery hands to the sign-in (D7) comes
  this way too: mobile `SignInSheet` opens with it filled in, and web `RecoverPage` passes it to `signInToAccount`
  (or fills `AccountLoginPage`'s field when it falls back to it).
- **A pending link or a pending reset of the profile** (D4 Linking, D7). While one exists, the key sealed in it wins
  over the stored one: linking's registration and login use the pending link's when the entered email is its own
  (another email's link with a new key writes its own pending link first, one without a key uses none), a reconnect
  the pending reset's.
- **Otherwise the stored key**: the unlock card (`useUnlock`'s `reconnectPassword` and its server fallback
  `unlockOnServer`), and the fresh logins of a signed-in device (`freshLogin`: password change,
  account deletion, two-factor).
- **The new key of a turn-on or rotation, not yet stored** (D6). It is kept with the new OPAQUE password for
  `confirmChange` and the reconnect after it. `connect(newPassword)` takes the typed password today, so these get the
  kept pair instead.

A key typed on a known device opens nothing by itself: the device wrap opens without it, and the login may run
minutes later (`useAutoReconnect`). Until then the typed key waits with the kept OPAQUE password.

Two rules then cover every flow below.

**Rule 1: only a proof changes the stored key.** Two things prove a key is the account's: a login that succeeded
and whose session is checked (`adoptSession`), and the server taking this device's reset (`finishPendingReset`, D7).
After either, the profile stores exactly the key it used: a typed, handed-over, pending-link or sealed key is written,
"none" deletes the stored key, the stored key changes nothing. A refused login changes nothing. The form says "Email,
password or secret key is wrong" and keeps the stored key selected, because the device can't tell a changed password
from a changed key. The only other write is removing the profile, which deletes the key.

**Rule 2: nothing commits a new key before the user holds it.** Wherever a device makes a new secret key or recovery
key for an account (registration, linking with a key, every recovery, turning the key on, rotating it), the emergency
kit with both is shown and saved (downloaded or printed, and confirmed) before the flow's first request: the fresh
login, `startRegistration`, `startRecovery` or `startPasswordChange`, or, offline, the device transaction that
replaces a wrap. Both keys are random and need nothing from the server (`generateRecoveryKeys` draws the recovery key
with `genKey`; only its wrap needs the account key), so each flow draws them first. The requests then run back to
back as today, inside the 5-minute attempt and fresh-login windows (`LOGIN_ATTEMPT_TTL_SECONDS`,
`FRESH_AUTH_WINDOW_MS`), however long the user takes over the kit. The recovery key follows this already
(`docs/architecture/auth.md`, Recovery): shown after `finishRegistration` or `finishRecovery`, a crash or a lost reply
there would lose it unseen. When the request is refused after the kit was saved, the dialog says that this kit is void
and the earlier one still holds (linking: until the link goes through, below).

**What a crash leaves.** By rule 2 the user holds every key that may have reached the server. By rule 1 the stored key
is the last one a login or a taken reset proved. So a crash between a commit and the proof after it leaves the device
with its old key: the next login is refused, the form asks, and the key typed from the new kit is stored by that
login. That is the only cost, in every flow.

**From registration to the first sign-in.** Registration stores nothing on the device (docs/architecture/auth.md):

- **Mobile** `SignUpSheet`: `registerNewUser` draws the keys and the kit (recovery key and secret key) is saved
  before `startRegistration` (rule 2); the keyring step after the server's answer wraps the account key with that
  recovery key. The secret key then goes with the email through `onSwitchToSignIn` to `SignInSheet`, which opens
  with the field filled, and its login stores it (rule 1).
- **Linking** (`registerLocalVault`, ADR 0001 D9) is how web, desktop and the extension create an account, and
  mobile's `CreateAccountSheet` too. With a secret key chosen it makes the key and a **new recovery key** (the device
  holds only the old one's wrap, so a kit with both needs a new one) and saves the kit with both. Nothing replaces
  the local vault's own recovery wrap until the account is proven:
  1. one transaction writes a **pending link** next to the creation's recovery wrap, which stays: the account's
     normalized email, the secret key and the new recovery wrap and verifier, sealed under the account key like the
     pending reset (D7), so on every platform it lives in the profile database and nothing goes to a keychain yet;
  2. `registerAccount` with the local keyring and the pending link's recovery wrap and verifier, its OPAQUE password
     derived with the pending link's key, and the login after it with that key;
  3. after that login is checked, the key goes into the platform's store (rule 1), then `saveAccount` replaces the
     recovery wrap with the server's (the pending link's) and drops the pending link in the same transaction, as it
     drops a pending reset. On web and the extension 3 is one transaction.

  Refused (invite, email taken, unreachable, a cut anywhere before 3): the profile still has its own recovery wrap,
  so the earlier kit still holds, and the new kit holds once a link goes through. While a pending link exists
  for the entered email, the link step offers no choice and uses it, with its key and recovery wrap: a registration
  that committed before an interruption is logged in to, never replaced by other keys, and the kit saved before the
  first attempt stays the one that holds. A cut between the key store and `saveAccount` leaves the same key in both
  places, and the repeated link finishes. Once linked, the dialog says that the earlier kit is void.

  **Another email after a failed link** (PB-255) gets new keys and a new kit; the same email keeps reusing the saved
  one. The saved kit names the first email and can't be printed again (the device keeps only the recovery key's wrap),
  and two accounts must never share the pending link's secret key and new recovery key. So the link step offers the
  choice again. With a key, it draws a new secret key and recovery key and shows a kit naming the new email, which says
  that the kit saved for the first one isn't for this account. The new pending link replaces the old one only once that
  kit is saved, and before the first request (rule 2). Without a key, the link uses the vault's own recovery key and
  nothing from the pending link. In "Create a vault" that recovery key is the one printed on the first email's kit (the
  vault's own), so if the first account was created unseen, both have it; the secret key stays the first one's only.
  "Create a vault" keeps that kit's email, and whether it holds a secret key, sealed under the account key until a link
  succeeds or a local recovery (PB-265), so a later link can say which kit holds.

  Known gap: if account A was created unseen (its reply was lost) and the user saves the kit of B, A's keys are gone
  from the device and going back to A is refused until A is recovered with its kit (D7), choosing this vault's
  password and "No secret key"; then the link goes through. This needs a lost reply, a change of email and a change
  back. Rejected: keeping one pending link per email (more to store and clean up for that rare case), locking the email
  until the user starts over (an extra step in the common case, a refused email), and keeping the keys with a note to
  correct the kit by hand (the kit stays wrong, and two accounts can share keys).

  **A registration that committed without the key.** A link without a key whose reply was lost, retried with one,
  finds an account that refuses the pending link's key for good. So after a refusal of the login with that key (not
  after throttling or a network error), the link tries **once** without it; one extra login attempt counts against
  the throttle. If that login opens this vault's own account (the same account key and keypair), it turns the secret
  key on there before going on: D6's password change within that login's session, with the pending link's key and
  recovery wrap, so the saved kit holds. The change ends every session, that one included, so the link logs in again
  with the key (another code with two-factor on). Only then does 3 run. A cut or a lost reply anywhere leaves
  the pending link: the next retry's login with the key either opens the account (the change went through) or is
  refused and the change is made again. An account that fails the checks, or that the password opens neither way, is
  refused as before, and the session is ended.

  **A local recovery since the registration.** The recovery key the user saved last must not be replaced on the
  device by the account's older one. So when the login returns another recovery wrap than the one being linked (the
  vault's, or the pending link's), the link puts that wrap and its verifier on the account before 3, through the same
  password change in the login's session, keeping the secret key the login used (or none), and logs in again. The
  server returns no verifier, so the three wrap fields are compared; equal wraps send nothing. A failed or unanswered
  change links nothing and leaves the device's wrap; the next link finishes it.

  A local recovery (`setLocalKeyMaterial`, ADR 0001 D10) drops the pending link in its transaction and issues its own
  kit with the recovery key alone: the pending link was never proven, and the next link offers the choice again. If
  that link's registration had committed, its account keeps the email and the old password, and the next link is
  refused as "email taken". The way out is recovering that account with the dropped kit (D7), choosing the local
  vault's password as the new one and "No secret key": the next link, with a key or without, logs in to that account
  (with a key, turning it on as above). The same way out holds when the local password changed after the registration
  committed. After a local recovery, that link puts the local vault's recovery wrap on the account (above), so the
  local recovery's key holds and the one issued by the server recovery stops working. The same goes for a key rotated
  from another device. A link that replaced the account's wrap without making a new kit says so, also on a retry from
  the same form after the profile couldn't be saved; since a retry after a lost reply finds the wraps equal, the
  "didn't finish" message says it as well. The key can be turned on in the settings once linked, and turned off there
  too. Linking without a key writes no pending link: no new recovery key, no kit, as today. `CreateAccountDialog` and
  `CreateAccountSheet` gain the kit step.

### D5 — Adding a device: setup code and manual entry

- A signed-in device shows a **setup code** in Settings → Security → "Add a device": a QR code and the same text,
  `lutrel-setup:1:<base64url of {email, secretKey}>`. The master password is never in it. It is shown only
  in an unlocked vault, after the master password is typed again (as for an encrypted export). It is never stored
  as a file, and the screen hides it on lock.
- **Mobile** scans it with the camera on its sign-in screen. **Web, desktop and the extension** take it pasted into
  the sign-in form, or the key typed by hand from the emergency kit. A camera scanner there is not worth its weight.
- The code names no server. Each build talks to the one server it was built for (`VITE_SERVER_URL`,
  `EXPO_PUBLIC_SERVER_URL`, the desktop CSP's `connect-src`), so a code can't point a device anywhere else.
- The QR code holds no URL that another app would open.

### D6 — Turning it on, off, rotating it

- **Registration** offers it after the password, already selected, with one line on what it protects and what it
  costs. Skipping takes one click. An option nobody notices protects nobody, so it starts selected. The human can
  flip that default without changing the rest.
- **Linking a local vault** (ADR 0001 D9) offers the same step, because linking is a registration.
- **Later, in Settings → Security → Secret key** (linked profiles, online): turn on, rotate, turn off. Each is a
  password change with the same password: fresh login, `user.startPasswordChange` / `finishPasswordChange`, a new
  record and server wrap in one transaction (ADR 0007 D2), `revokeUserSessions`. The other devices are signed out.
  They sign in again with the new key, by setup code or kit, or without one after it was turned off.
- **Order:** the new kit is saved (rule 2) before the fresh login, so `startPasswordChange` and
  `finishPasswordChange` run inside its window as today. The new key (or none) is kept with the
  kept OPAQUE password, as the change keeps its new password wrap (`keepOpaquePassword`, `keptPasswordKeys`), so
  the login after it stores it (rule 1), with the new recovery wrap from its key set. Refused
  (`PasswordChangeFailedError`): nothing changed, and the dialog says the old kit still holds. Unanswered
  (`PasswordChangeUnconfirmedError`): `confirmChange` connects with the new password and key; rejected, with the
  current password and the stored key; unreachable, `useAutoReconnect` retries the kept pair. A device closed in
  between keeps the old key (What a crash leaves).
- **On and rotate also issue a new recovery key**, so the new emergency kit holds both keys and replaces the old
  kit whole. The password change then takes a new recovery wrap and verifier instead of carrying the old ones over.
  Turning the key off keeps the recovery key, and the old kit's recovery key stays valid.
- **On and rotate win over a reset pending elsewhere.** Another device's offline reset proves the old recovery key
  (ADR 0001 D10 amended). A password change carries the recovery wrap over, so that reset still wins; a new recovery
  key spends its proof, so `finishPendingReset` there is refused and drops it. That device stays `offline` until a
  login with the account's current password and the new kit's key.
- **A password change** keeps the key: the new OPAQUE password is derived with the stored one.
- Settings shows "On" when the profile stores a key. Any change elsewhere signs the device out, so that is never
  stale for long.

### D7 — Recovery and the recovery key

The recovery key never needs the secret key. `recovery.startRecovery` checks only `recoveryAuthKey`, and the
recovery wrap opens with the recovery key alone.

- **Recovery is a new registration**, so it offers the registration's step (D6) and doesn't need to know whether the
  account had a key: the server can't say (D3), and the device need not. The choices are "New secret key" and
  "No secret key", plus "Keep this device's secret key" when the profile stores one. That one is selected when it is
  offered, "New secret key" otherwise, as at registration. "No secret key" is a plain choice, one click away, so the
  key stays optional. The new kit holds the new recovery key and whatever secret key the account now has.
- **Every recovery** follows rule 2: the kit is saved before the write that commits it. It then hands the email and
  the chosen key, in memory, to the sign-in it leads to (never in the URL): web `RecoverPage` through
  `signInToAccount` in `openVault`, or the `AccountLoginPage` it falls back to; mobile `RecoverSheet` through
  `onSwitchToSignIn` to `SignInSheet`. That login stores the key (rule 1), on the kept profile or a new one.
- **Through the server** (`recoverAccount`: the device has no recovery wrap of the account). It draws the new
  recovery key and secret key and saves the kit before `startRecovery` (rule 2); the new recovery wrap is made once
  the reply has opened the account key, and `finishRecovery` follows at once. The account's profile is removed
  afterwards, or kept only for its unsent changes (`use-recovery.ts`), as today. A reply that doesn't come resolves
  at the sign-in: the new password with the kit's key opens the account if the recovery went through; if not,
  nothing changed.
- **On the device, online** (`recoverOnDevice`, always local-first, ADR 0001 D10 amended). `sendNow` commits the
  reset to the server before anything is stored on the device, so the kit is saved before `sendNow`, and `sendNow`
  derives the OPAQUE password with the chosen key. Taken: the device stores the new wraps and clears the pending
  recovery, as today, and the key reaches the store through the sign-in it is handed to. Refused: nothing changed on
  either side, and the kit is void. Cut off after `sendNow`: What a crash leaves.
- **On the device, offline or unreachable.** The kit is saved, then one transaction writes the new password wrap,
  the recovery wrap and the pending recovery (`setLinkedRecovery`). The pending recovery (`pendingRecoverySchema`,
  sealed under the account key) gains the chosen key, or none. The key goes into the seal, not the platform store,
  because a keychain item (desktop, mobile) can't be written in the profile database's transaction. While it
  exists, its key is the profile's, and only the account key opens it. So `unlockLocal`, which derives the kept
  OPAQUE password before the vault opens today (`reconnectPassword`), derives it after the vault opens when the
  profile has a pending reset (`pendingRecovery`, known from the profile before the unlock), with the sealed key.
  `finishPendingReset` registers with that password, and when the server takes it, the key goes into the platform's
  store (rule 1) before the pending recovery is cleared. When the pending recovery is cleared doesn't change: on the
  server's answer, taken or refused, before the login (`use-connect-server.ts`). So a second reset on the device
  never reuses a spent proof (`recoverLinkedVault` reads an earlier pending one's). The login after it uses the
  password already derived with the sealed key. Cut off between the server's answer and the key store, the next
  unlock derives with the stored key, which the server no longer takes: What a crash leaves. A reset refused for
  real (recovered elsewhere, D6) fails the login as well, and the device stays `offline` until a login with the
  account's current password and key, typed.
- **Losing the secret key but keeping the recovery key** recovers the account on any device. Losing the key only
  costs anything on new devices: the devices that hold it go on signing in.
- **Explaining two codes.** They differ in look (D2) and in name, and the kit and the dialogs give each one line.
  The secret key is "needed with your password to sign in on a new device". The recovery key "replaces your password
  and secret key if you lose them". The user never types the recovery key to sign in, and never needs the secret key
  to recover.

### D8 — What stays without it

- **Local vaults** (`local` profiles): none. Turned on only when linking, or later for the account. A pending link
  (D4) is used only by a link, and dropped by a local recovery.
- **Encrypted exports:** their own password, as today.
- **Unlock** on a known device opens with the device's password wrap, quick unlocks and the login bundles, unchanged.
  For a linked profile the OPAQUE password it keeps is derived with the pending reset's key (after the vault opens,
  D7), else the stored key (D4).
- **Device login** (WebAuthn, Touch ID; ADR 0004) and the desktop → extension unlock: no OPAQUE, unchanged.
- **Reconnect** keeps using the kept OPAQUE password (`keepOpaquePassword`), with the key it was derived with, so its
  login can store that key (D4, rule 1).
- **Two-factor** stays. The secret key is not a second factor: the server can't check it apart from the password,
  and it doesn't stop a phished login on a device that holds it.

## What this protects against

| Attacker has | Without a secret key (ADR 0007) | With a secret key |
| --- | --- | --- |
| Database only | no offline guessing | no offline guessing |
| Database and OPRF seed (host compromise, malicious operator) | offline guessing at the KSF's cost | no offline guessing |
| A device's profile database (copy, OS backup) | offline guessing against the device wrap | unchanged; the key is in it on web and extension. Not in an OS backup of mobile or of a desktop build with the data protection keychain; an unsigned or dev desktop build's login keychain is in Time Machine, under the login keychain's password. While a pending link or pending reset exists, the key is also sealed in the profile database under the account key, so any backup taken then holds it there |
| Database, OPRF seed and the key (web or extension profile copy, setup code, kit) | — | offline guessing at the KSF's cost |
| The emergency kit | the recovery key: a password reset | the same; the secret key alone opens nothing without the password |
| The kept OPAQUE password (memory of an unlocked device) | one HKDF per password guess | needs the key as well |

The right column holds for an account that had the key from registration. **An account that turns it on later**
keeps its account key (D6 changes only the record and the wraps), and database backups from before still hold the old
OPAQUE record and server wrap. With such a backup and the OPRF seed, the old password is still guessed at the KSF's
cost, and the account key it opens opens today's vault keys and records too. Turning the key on protects against
breaches from then on, not against backups already taken. Only a new account key would close that, which this ADR
doesn't add.

## Rejected

- **Required for every account.** Decided against by the human: optional.
- **Mixing the key into `export_key` or the server wrap only.** The OPAQUE record would stay open to guessing with
  the OPRF seed, and the password it gives up opens every device copy.
- **Mixing the key in after OPAQUE's Argon2id** by patching `@cloudflare/opaque-ts`. No gain over D1, and one more
  patch to re-check on every upgrade.
- **Mixing the key into the device's password wrap.** It would protect a desktop or mobile backup of the profile
  database. But an offline unlock would then depend on a keychain item that a restore or an OS change can drop, and
  turning the key on or off would mean rewrapping on every device. Web and the extension keep the key in the same
  database, so they would gain nothing. It can be added later per platform without touching the server.
- **A flag from the server ("this account uses a secret key").** A fake flag for unknown emails would hide whether
  an account exists. The real flag would still tell an attacker which accounts lack a key.
- **One code instead of two** (the recovery key as the secret key, or one derived from the other). Each sign-in on
  a new device would then handle the code that resets the password. Decided against by the human.
- **Keeping the secret key on the server, wrapped by the account key,** so that recovery could keep it. Whoever
  opens the account key has no use for it. It would be one more stored secret, for a choice D7 already offers on a
  device that holds the key.

## Consequences

- No migration and no break: accounts without a key derive what they do today. Lutrel has no users, so none have a
  key yet either.
- The server gains no column and no flag. `finishPasswordChange` takes an optional new recovery wrap and verifier
  (D6). Otherwise only the clients change: `pendingRecoverySchema` gains the key, the profile database a sealed
  pending link (D4), every flow that makes keys draws them and saves the kit before its first request (rule 2), and
  the kept OPAQUE password keeps its key.
- Desktop: three keychain commands (read, write, delete the item; data protection keychain when its write probe
  passes, login keychain otherwise, D4), granted to the main window as the session commands are.
  Mobile: one more SecureStore item per profile.
- An account with a key that loses both the key and the recovery key can't be opened on a new device. The devices
  that hold the key still sign in, and their vaults still unlock offline. The kit is the answer: registration,
  linking with a key, recovery, turning on and rotating all issue a complete new one.
- At implementation, `docs/architecture/auth.md` (registration, login, password change, recovery, emergency kit),
  `docs/security/threat-model-inputs.md` (the table above, the device assets), the key hierarchy in `AGENTS.md` and
  `packages/crypto/CLAUDE.md` are updated.

## Tests

- The server's data (record, server wrap, key set), the OPRF seed and the right master password don't open the
  account key without the secret key. With it they do.
- The secret key and the setup code never appear in a request, the database, Redis, the logs or an error report
  (`no-secret-leak.int.test.ts`).
- An unknown email, a wrong password, a wrong secret key and a missing one give the same error, the same response
  shape and the same throttle count, and none of them sends `finishLogin`.
- Rule 1: a login with a typed key stores it, a login without a key deletes the stored one, a refused login changes
  neither. A key typed on a known device whose login runs later (`useAutoReconnect`) is stored by that login.
- Rule 2, per flow (registration, linking with a key, recovery through the server, on the device online and
  offline, turn on, rotate): no request and no wrap transaction is sent before the kit is confirmed saved, a kit
  step longer than 5 minutes fails nothing, and a refusal after that says the kit is void.
- A key made at registration reaches the first sign-in (mobile `SignInSheet` prefilled) and is stored by it.
- Linking with a key writes the pending link and keeps the creation's recovery wrap; a refused registration (invite,
  email taken, unreachable) leaves that wrap opening with the earlier recovery key. Repeated after a refusal or after
  a registration that committed, it reuses the pending link's keys without a new kit and opens the account. Another
  email gets new keys and a kit of its own, or without a key the vault's own recovery key. Only the
  checked login stores the key and replaces the recovery wrap. A local recovery drops the pending link. Over an
  account registered without the key, the retry turns it on with the saved kit, also after a lost or untaken change.
- Recovery through the server and on the device online hand the key to the sign-in that follows (`RecoverPage`
  through `signInToAccount`, `RecoverSheet` to `SignInSheet`), which opens the account and stores it. Cut off
  after `sendNow`, the next login with the stored key is refused and the key from the kit opens the account.
- An offline reset seals the chosen key in the pending recovery. The unlock, `finishPendingReset` and the login
  after it use it, and the key is stored when the server takes the reset, before the pending recovery is cleared. An
  unlock with a pending reset derives the kept OPAQUE password after the vault opens. The pending recovery is
  cleared on the server's answer, as today, and a second reset on the device after it doesn't reuse the spent proof.
- A turn-on or rotation makes another device's pending offline reset be refused; that device signs in with the new
  kit.
- An unanswered turn-on or rotation settles through `confirmChange` in both outcomes (committed, not committed), and
  a device closed before that signs in with the key typed from the new kit.
- A setup code holds only the email and the key.
- An account without a key derives the pinned OPAQUE password of today; an account with one, the pinned value of D1.
- Recovery with the recovery key alone, on a device without the secret key, opens the account with each choice
  (new key, no key, keep the stored one), and the new key works on a second device.
- Turning the key on, rotating it and turning it off sign the other devices out. The new kit's keys sign in on a new
  device, and the old key no longer does.
- Offline unlock works with the key item missing (desktop, mobile) and is unaffected by turning the key on or off.
- The parser takes dashes, spaces, lowercase and the Crockford look-alikes. The Luhn mod 32 check character catches
  every single-character substitution (exhaustively over a fixed key) and is checked against known vectors; a
  recovery key in the field is named as one.
- Registration, sign-in on a new device (setup code and manual entry), unlock, password change and recovery are
  covered on web, desktop, mobile and the extension.
