# ADR 0006 — Vault sharing: hybrid post-quantum sealing (X-Wing)

- **Status:** Accepted
- **Date:** 2026-12-18
- **Tracking:** PB-207 (follows ADR 0001 D7)

## Context

Sharing (ADR 0001 D7) seals a vault key to the member's public key. The seal was X25519 only: an ephemeral X25519
key against the recipient's key, plus the sender's static X25519 key against the recipient's (HPKE auth mode). The
account activity log seals device names the same way, without the sender part.

Whoever keeps a sealed box and the vault's ciphertext can open both once X25519 is broken by a quantum computer
("harvest now, decrypt later"). The server deletes a box once the member accepts it, but pending invites, key
updates not yet accepted, database backups or a malicious server can still hold a copy. Personal vaults are not
affected: their key is never sealed to anyone.

Lutrel has no users yet, so the format can change without a migration.

## Decision

1. **The seal is hybrid: X-Wing replaces the ephemeral X25519 step.** X-Wing (X25519 + ML-KEM-768,
   `draft-connolly-cfrg-xwing-kem`) encapsulates a secret to the recipient's X-Wing key. The sender × recipient
   X25519 step stays, because a KEM alone doesn't prove who sealed the box. Both secrets go into HKDF-SHA256
   (`lutrel/seal/auth/v2`), salted with the KEM ciphertext, the recipient's whole public key and the sender's whole
   public key; XChaCha20-Poly1305 with the AAD `lutrel/vault-key-seal/v2/<vaultId>/<keyVersion>`. A box is
   `kemCiphertext (1120) ‖ nonce (24) ‖ ciphertext + tag` (1192 bytes for a vault key).
2. **The anonymous seal** (device names in the account activity log, written by the server) uses X-Wing alone:
   HKDF (`lutrel/seal/anonymous/v2`) salted with the KEM ciphertext and the recipient's public key, AAD
   `lutrel/account-event-device/v2`.
3. **Keypair.** A user's public key is `X-Wing public key (1216) ‖ X25519 sender key (32)` (1248 bytes). The X25519
   sender key is a separate key, never X-Wing's internal one. The private key is both 32-byte seeds (64 bytes), wrapped
   by the account key (AAD `lutrel/user-private-key/v2/<keyVersion>`). `unwrapUserPrivateKey` derives both public
   halves from the seeds and refuses a wrap that doesn't match either of them.
4. **Fingerprint** (`lutrel/public-key-fingerprint/v2`) covers the whole public key, so the server can't swap one
   half and keep the code the users compared.
5. **Clean break.** The schemas take only the new sizes, and the crypto refuses a public key, private key or box of
   the X25519-only format. No migration, no fallback.

### Why hybrid, and why X-Wing

ML-KEM is new: the scheme and, more so, its implementations have had far less scrutiny than X25519. ML-KEM alone
would trade a known future risk for an unknown present one. A hybrid stays safe as long as either part holds. X-Wing
is the hybrid that is being standardised for general use (and the same pair TLS uses, `X25519MLKEM768`, which our
deployment already prefers): one fixed combiner, no parameters to get wrong, and a security proof that covers the
combination. A home-made combination of ML-KEM and X25519 would need its own analysis.

### Why sender authentication stays X25519

Forging a sender needs a quantum computer at the time of the attack: recorded boxes are not at risk from it,
since the box's confidentiality rests on X-Wing. Post-quantum authentication means signatures (ML-DSA) or a
post-quantum authenticated KEM, both larger and slower, and it would change how members verify each other. It is a
later step; the fingerprint already covers the whole public key, so adding a signature key then is another key in
the same format change.

### Library

`@noble/post-quantum` (`ml_kem768_x25519` from `hybrid.js`), pinned to **0.8.0** (exact version in
`packages/crypto/package.json`). It fits the stack (same author and style as `@noble/curves`, `@noble/hashes`,
`@noble/ciphers`, pure TypeScript with no native code, so the same code runs on web, Node, the extension and Hermes).
Trade-offs:

- It has **no independent audit** (unlike `@noble/curves` and `@noble/hashes`), and it **doesn't claim
  constant-time execution**. Timing matters most for decapsulation: here it runs on the user's device, on boxes
  the server hands it, at the user's pace, not as an oracle a remote attacker can query at will.
- **X-Wing is still an Internet-Draft.** The version this release implements is checked against the test vectors of
  `draft-connolly-cfrg-xwing-kem-11` (`packages/crypto/test/fixtures/xwing-draft-11.json`). A library upgrade
  that changes the output fails that test; a change of draft means a new format version (`v3` strings), not a silent
  upgrade.

### What stays classical

- **OPAQUE** (login, registration): an attacker who records a login can't decrypt anything later with a quantum
  computer alone; the account key never travels. A post-quantum OPAQUE isn't standardised. Its curve is a separate
  decision (PB-208).
- **Device login signatures** of the web app and the extension (WebAuthn): the authenticator decides. The key
  exchange of every device login is X-Wing and the desktop app also signs with ML-DSA-65 since 2026-12-29 (ADR 0004,
  amendment). It produces a session key for signing requests, not long-term secrets: breaking it later gives no
  access to recorded data.
- **Passkeys / WebAuthn**: the authenticators decide their algorithms.
- **Desktop native messaging pairing** (Ed25519 / X25519): the sealed login bundle crosses a local socket, not the
  network.
- Symmetric encryption (XChaCha20-Poly1305, 256-bit keys) and hashing are already post-quantum safe.

## Consequences

- A public key is 1664 base64 characters (was 44), the wrapped private key 108 (was 64), a sealed vault key 1592
  (was 140). The Postgres columns are unbounded `varchar`; the unique btree index on `user_key_pairs.publicKey`
  holds the larger value (tested in `packages/db/test/constraints/user-key-pairs.test.ts`). `vault.rotateKey` with
  the most members (256) sends about 450 kB, under the 1 MiB request limit.
- Key generation, seal and open each run an ML-KEM operation (a few milliseconds on a laptop). A rotation seals once
  per member. Phone timings (Hermes) are to be measured on a real device.
- Old dev accounts and devices have keys of the old format: they fail to unlock their keypair. Reset the dev database.
