# packages/crypto

The key hierarchy diagram is in the root `AGENTS.md`.

## Password KEK params and Argon2

Password KEK params (`@repo/crypto` `hash.ts`): each wrap stores its Argon2id params. A new wrap (login on a new device,
local vault, password change, recovery, export) takes this device's set from `PASSWORD_KEK_PARAM_SETS` (strongest that fits
`PASSWORD_KEK_BUDGET_MS`, measured once per run by `devicePasswordKekParams`, never below the 64 MiB floor). Unlock rekeys
only a wrap below the floor (`needsPasswordKekRekey`): each device has its own wrap, never uploaded (ADR 0007).
Tests pin params with `setPasswordKekParams` (skips calibration).
Every stored or received set of params (the device's password wrap, an export file's `kdf`) is
checked against `argonParamsSchema` (`@repo/schema`); tests that derive with t:1 m:8 relax it with `relaxArgonBounds`
(`@repo/schema/testing/relax-argon-bounds`, called by the server, client and web test setup).
Argon2id itself (`util/argon2-impl.ts`): web / Node run hash-wasm (WASM inlined in the bundle, needs
`'wasm-unsafe-eval'`), falling back to @noble per thread once the WASM fails; mobile `react-native-argon2`. Web derives in the
worker (`argon2WorkerService`; `genPasswordKek` takes it as `derive`), in-thread where there's no `Worker` (Node).
The web worker services (Argon2, strength, decrypt) share `util/worker-client.ts` (`WorkerClient`: lazy worker, replies
by id, a load error fails every waiting call and reaches its `onFailure` hook even with none waiting; events from a
replaced worker are ignored;
`runOffThread` / `hasWorker`: the in-thread fallback where there's no
`Worker`). Record decryption (`decrypt-in-thread.ts`) is the same code in the decrypt worker, on mobile and in Node;
`init` transfers the vault key buffers to the worker, `wipe` rejects pending decrypts and zeroes the worker's keys
(so does an uncaught error on the worker global: `WorkerClient` then terminates it without a wipe).
The decrypt service remembers a worker failure through `onFailure`, a crash with no request waiting included: every
decrypt rejects with `DecryptWorkerLoadError` and starts no keyless worker until the next `init`.
`argon2Async(variant, …)` also does Argon2d (KeePass import only); on mobile Argon2d and binary passwords run on @noble (JS thread).

## OPAQUE KSF

The suite is `opaqueConfig` (`src/opaque.ts`, P-384): server, clients, dev seed and tests all take it from here.
`services/opaque-ksf.ts` (`opaqueKsf`, passed to every `OpaqueClient`): Argon2id m=64 MiB t=3 p=4, 16 zero bytes of
salt, 48 bytes out (`util/opaque-argon2.ts`, ADR 0002 D2; fixed for every device, changing it breaks every
registration, the pinned value in `test/opaque-argon2.test.ts` guards it). Web runs it in the Argon2 worker
(`argon2WorkerService.opaqueKsf`, same queue), in-thread without `Worker` (Node; `opaqueKsfInThread` for the dev
seed and server tests, outside a client bundle); mobile the native Argon2id of react-native-quick-crypto (`.native.ts`,
binary input). An async `harden` needs our patch of @cloudflare/opaque-ts
(`patches/@cloudflare__opaque-ts@0.7.5.patch`, awaits it): re-check it on every library upgrade.

## Password normalisation (NFKC)

Every derivation from a password goes through `normalizePassword` (NFKC): `genPasswordKek`, `deriveOpaquePassword`, and
in `packages/client` `derivePasswordKek`, the rekey and the export key. `retrievePRK` / `argon2idAsync` take the string
as given. No raw-form fallback. Details: `docs/architecture/auth.md`.

## Secret key (ADR 0008)

`src/secret-key.ts`: `generateSecretKey`, `formatSecretKey` (`L1-` and groups, Luhn mod 32 check character),
`parseSecretKey` (on the device only; names a recovery key typed in its place). A `SecretKey` is the ASCII of the
canonical form, the bytes `deriveOpaquePassword` mixes in with a second HKDF (`lutrel/opaque-password/secret-key/v1`,
ADR 0008 D1); without one only the first HKDF runs (ADR 0008 D1's `p`). Both values are pinned in `test/hash.test.ts`. It is an input to
the OPAQUE password only: never to the password KEK, the recovery KEK or an export. Never send or log the key
(`apps/server/test/integration/no-secret-leak.int.test.ts`).

## Key buffers

The WebAuthn PRF output is wiped once the biometric KEK is derived (`biometricKekFrom`, zeroes the browser's buffer).
The extension splits the prompt (`createPrfCredential` / `getPrfOutput`, rpId passed in) from the wrap
(`wrapAccountKeyWithPrf` / `unwrapAccountKeyWithPrf`): the output crosses its messaging as base64, wiped at both ends.
A login's session key stays bytes (`deviceSessionKeyBytes`, OPAQUE's `session_key`); `deriveSessionSecret` hashes its
base64 text (what the server derives from) from a wiped buffer, never a string.

## Wraps

Wraps are XChaCha20-Poly1305 with AAD (`packages/crypto/src/user-keys.ts`, `user-key-pair.ts`): the
account key's is purpose-only (`lutrel/account-key/v1`), the server's copy of it has its own
(`lutrel/server-account-key/v1`, also the HKDF info of its KEK from OPAQUE's `export_key`:
`wrapAccountKeyForServer`, ADR 0007), so neither opens as the other. A vault key's binds
`vaultId` + `keyVersion`, the private key's its `keyVersion` (`lutrel/user-private-key/v2`;
`unwrapUserPrivateKey` also checks both halves against the public key). Password change / rekey / recovery
rewrap only the account key; the keypair is created once (`createKeyring`) and stays. A public key
is verified out of band by its `publicKeyFingerprint` (30 digits, over both halves).

## Passkey keys (ML-DSA-44)

`ml-dsa.ts`: the extension's post-quantum passkeys (`apps/extension/CLAUDE.md`, Passkeys). `ml_dsa44` from
`@noble/post-quantum/ml-dsa.js`, pure ML-DSA, empty context. The private key is the 32-byte seed, stored as PKCS8 in
RFC 9881's seed form (`mlDsa44Pkcs8`), the public key as SPKI; the test checks both against Node's WebCrypto. The
expanded secret key exists only inside one call and is wiped after it.

## Device login (ADR 0004)

`device-login.ts`: the X-Wing key exchange, the challenge over it and the session key, for web, extension and desktop.
`desktop-device-key.ts`: the desktop app's device key, Ed25519 + ML-DSA-65 (`ml_dsa65`, pure, empty context) from the
Touch ID secret. Key, public key and signature are the Ed25519 half ‖ the ML-DSA half; `verifyDesktopDeviceLogin` (the
server's check) needs both signatures. A changed format means new `v3` strings and a new `DESKTOP_KEY_ALG`.

## Sharing keypair and seals (ADR 0006)

Public key `X-Wing (1216 bytes) ‖ X25519 sender key (32)`, private key the two 32-byte seeds (64). X-Wing is
`ml_kem768_x25519` from `@noble/post-quantum/hybrid.js`, pinned to an exact version and checked against the draft's
test vectors (`test/fixtures/xwing-draft-11.json`): an upgrade that changes the output fails it, and a new draft
means new `v3` strings, not a silent change. Never use X-Wing's internal X25519 key for the sender check.
`sealVaultKey` / `sealToPublicKey`: X-Wing to the recipient + sender × recipient X25519, both into HKDF
(`sealKey`) salted with the KEM ciphertext and both whole public keys; box `kemCiphertext ‖ nonce ‖ ciphertext`.
`sealAnonymous` (account event device names, sealed by the server): X-Wing alone. The seal and open functions take
the loaded keypair (`UserSecretKeyPair`: private key + the public key `unwrapUserPrivateKey` checked), so a seal
doesn't derive the sender's ML-KEM key again per member. The X25519-only v1 sizes are refused everywhere.

Records: the AAD binds `cryptoVersion/stage/vaultId/recordId` (`src/vault-data.ts`), so a record never opens in another
vault; a `sealed` one also `version/keyVersion/state` (`recordCipherContext(row, stage)`). `cryptoVersion` is the format
(`RECORD_CRYPTO_VERSION`), not the stage: the store derives that from `syncState` (`storedRecordContext`). Drafts
(pending) are sealed at push (`secretsStore.sealRecord`, ADR 0001 D11 amended 2026-11-16).
