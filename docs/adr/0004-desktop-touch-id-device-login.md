# ADR 0004 — Desktop Touch ID signs in with a device key, not a stored session secret

- **Status:** Accepted (amended 2026-12-29: X-Wing key exchange, ML-DSA-65 next to Ed25519)
- **Date:** 2026-12-13
- **Tracking:** PB-136 (follow-up of PB-126)

## Context

The desktop app (`apps/desktop`, origin `tauri://localhost`) can't use WebAuthn: there is no rpId domain. Its Touch ID
unlock (PB-126) reads a random 32-byte secret from a data protection keychain item only a Touch ID match of the
currently enrolled fingers opens (`kSecAccessControlBiometryCurrentSet`), and that secret wraps the account key. It
held no server credential, so after a Touch ID unlock a linked profile stayed `offline` (no sync, no live updates)
until the password was typed. Getting the server session back needs a credential the Mac can present without the
password, while the server never learns the password or the account key (OPAQUE stays as it is).

## Options

1. **Store a session secret behind the keychain item** (an OPAQUE-derived value, a long-lived token or the session
   key). A bearer secret: whoever copies it signs in from anywhere, until it expires. The server can't tell this Mac
   from a copy, and can't revoke one device's copy without a credential per device anyway. An OPAQUE-derived value
   would be a password equivalent on disk.
2. **A per-device signing key, like the web biometric device login.** The server holds only a public key per
   device; each login signs a fresh server challenge that covers both X25519 ephemerals, so the session key is
   bound to the signature and a recorded login replays nothing.
3. **A Secure Enclave key** created by the Rust shell with the biometric access control. The private key would never
   reach the page, but it needs new native code and commands (key creation, signing, migration of enrollments) that
   can only be tested on a signed build, and code in the window can make the Enclave sign after a match anyway.

## Decision

Option 2, with the key derived from the Touch ID secret: device key = Ed25519 from HKDF(secret,
`lutrel/desktop-device-key/v1`) (`@repo/crypto` `desktopDeviceKey`). It is never stored; it exists only while the
keychain item does, so it needs the same Touch ID match as the account key, and a change of the enrolled fingers,
which makes macOS drop the item, ends it too.

- Enrollment of a linked profile registers the public half (SPKI) as a device credential through the existing
  `user.registerDeviceCredential` (fresh password login), with algorithm `DESKTOP_KEY_ALG` (-65537, COSE private-use
  range) and a random 32-byte credential id. No new table or column.
- The device login is the web one (`login.startDeviceLogin` / `finishDeviceLogin`, `passwordless`, two-factor,
  `SESSION_MAX_AGE_MS` since the last password login, revocation with the session), except the proof: an Ed25519
  signature over `lutrel/desktop-device-login/v1` + the challenge, without a WebAuthn envelope. The server accepts
  only that form for a `DESKTOP_KEY_ALG` credential and only a full WebAuthn assertion for any other: a key whose
  holder can sign arbitrary bytes must never pass for an authenticator that checked the user.

## Consequences

- A copy of the Mac's disk (profile database, login keychain) holds no server credential: the device key needs the
  data protection item, which is device-only, never backed up and released only after a Touch ID match.
- Revocation is per device: revoking the Mac's session (Settings → Devices & activity), signing out the others, a
  password change or a recovery delete its credential, and the next Touch ID unlock falls back to the password.
- The page holds the device key for a moment after each match, like the account key it already holds; code in the
  window can sign one device login per match. Option 3 would not change that and is left open should the window
  ever hold less than the vault.
- No attestation and no signature counter: the server can't tell this key from one held elsewhere, as with web
  credentials (`docs/security/threat-model-inputs.md`, Open items).
- Existing Touch ID enrollments of linked profiles carry no device login; the app offers enrollment again after the
  next password unlock.

## Amendment 2026-12-29: post-quantum key exchange and signature (PB-212)

Neither a recorded login nor, on the desktop, a forged proof should rest on elliptic curves alone. The gain is small:
device login protects sessions, not vault keys, and post-quantum TLS already covers recorded traffic.

- **Key exchange, every device login (web, extension, desktop):** X-Wing (X25519 + ML-KEM-768, ADR 0006) replaces the
  two X25519 ephemerals. `startDeviceLogin` answers with the server's ephemeral public key (1216 bytes), the client
  encapsulates to it before it signs and sends the ciphertext (1120 bytes) with `finishDeviceLogin`: the same two
  round trips. The challenge (`lutrel/device-login/v2`) hashes the nonce, that public key and that ciphertext, and
  salts the session key (`lutrel/device-session/v2`). Both sides drop their halves with the login.
- **Desktop signature:** the device key is an Ed25519 and an ML-DSA-65 key (FIPS 204, category 3 like ML-KEM-768),
  two seeds from one HKDF of the Touch ID secret (`lutrel/desktop-device-key/v2`, 64 bytes). Both sign
  `lutrel/desktop-device-login/v2` + the challenge. Public key and signature are the Ed25519 half followed by the
  ML-DSA half, fixed sizes (1984 and 3373 bytes), and the server requires both signatures: a proof with one missing
  has the wrong size, one with either wrong is refused. So a forgery has to break both schemes.
- **A new algorithm id**, `DESKTOP_KEY_ALG` -65538. An Ed25519-only credential (-65537) matches no algorithm the
  server verifies: its login is refused, the app forgets the enrollment and offers Touch ID again after the next
  password unlock. No migration (there are no users yet) and no fallback; the column is an unbounded `varchar`.
- **Web and extension signatures stay classical:** the platform authenticator picks from `SUPPORTED_COSE_ALGS`. ML-DSA
  joins that list once browsers and operating systems support it.
- ML-DSA-65 comes from `@noble/post-quantum`, as X-Wing does, on the server too (Bun's `node:crypto` isn't relied on
  for it): no independent audit, no constant-time claim. The Ed25519 half doesn't depend on it.
