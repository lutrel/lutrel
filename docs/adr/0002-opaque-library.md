# ADR 0002 — OPAQUE library: `@cloudflare/opaque-ts`

- **Status:** Accepted (amended 2026-12-18: P-384 and the Argon2id KSF)
- **Date:** 2026-05-21 (written down 2026-11-19)
- **Tracking:** none; the switch is commit `3cffcae8`. The amendment: PB-208

## Context

Registration, login, password change and recovery all run OPAQUE (`docs/architecture/auth.md`), and the same
protocol code has to run in three places: the Bun server, the web app (Vite) and the mobile app (React Native on
Hermes). The first implementation used `@serenity-kit/opaque`. Its 0.8 and 1.x releases don't work together, and
that split caused mobile login failures.

## Decision

Use `@cloudflare/opaque-ts` on server and client, with the `OPAQUE_P384` configuration (`opaqueConfig` in
`@repo/crypto`, the one constant server, clients, dev seed and test setups share).

- It is pure TypeScript on `crypto.subtle`, with no WebAssembly to load, so one package runs on Bun, in the Vite build
  and in React Native, where `react-native-quick-crypto` provides `crypto.subtle` (installed in
  `apps/mobile/src/app/_layout.tsx`).
- The key stretching function is supplied by us: Argon2id from `@repo/crypto/services/opaque-ksf` (D2).

Rejected alternative:

- Staying on `@serenity-kit/opaque` and pinning one release line on every platform: the version split was what
  broke mobile login.

### D1 — P-384 instead of P-256 (2026-12-18)

The suite moved from `OPAQUE_P256` (P-256, SHA-256) to `OPAQUE_P384` (P-384, SHA-384). The classical security
level goes from about 128 to about 192 bits. In Node the curve work costs about as much as the KSF in a login; the
cost on a phone is not measured yet (PB-208).

Limits:

- It is **not** post-quantum. A quantum computer that breaks P-256 breaks P-384 with moderately more resources;
  only a successor protocol fixes that, tracked separately.
- SHA-384 makes the hash-sized values 48 bytes: the session key, the export key, the OPRF seed and the masking key.
  Nothing of ours assumes 32 bytes there (`deriveSessionSecret` takes any length, the fake record derives
  `Nh` bytes, `env.ts` checks the secrets against the config's sizes).
- The curve math is pure JavaScript (the sjcl copy inside `@cloudflare/voprf-ts`); only SHA-384 and HMAC come from
  `crypto.subtle`, on mobile from `react-native-quick-crypto`. Behaviour and timing on real phones are still to be
  checked (PB-208).

Rejected: P-521, a larger step than the threat needs, with the same quantum limit.

### D2 — OPAQUE's KSF: Argon2id, 64 MiB, 3 passes (2026-12-18)

The KSF was scrypt (N=32768, r=8, p=1, 32 MiB), weaker than the Argon2id of the password KEK (64 to 128 MiB, 3
passes). Someone with the database and the server's OPAQUE secrets could guess master passwords at the cheaper
scrypt cost. It is now Argon2id at the password KEK floor: m=64 MiB, t=3, p=4, salt 16 zero bytes and an output of
`Nh` (48) bytes, the shape RFC 9807 gives for Argon2id (`util/opaque-argon2.ts`).

- The parameters are fixed, not calibrated per device: every device of an account must derive the same value, and an
  unknown email gets the same parameters as a known one, so the login answer tells nothing.
- Web runs it in the Argon2 worker (hash-wasm, @noble as fallback), Node in-thread, mobile with the native Argon2id
  of `react-native-quick-crypto` (binary input; `react-native-argon2` takes only strings). All are RFC 9106,
  byte-identical; a pinned value in `test/opaque-argon2.test.ts` fails on drift.
- A login now pays two memory-hard derivations, the KSF and the password KEK. In Node on an Apple M-series laptop the
  KSF takes about 160 ms (hash-wasm); the times on a phone, before and after, are recorded in PB-208.

Rejected:

- Keeping scrypt, or raising it to 64 MiB: a second memory-hard function next to Argon2id, with its own native
  implementation on mobile, for no gain.
- 128 MiB like the strongest password KEK set: the KEK may calibrate down to the floor on a slow device, the KSF
  can't, so the floor is what every device can afford.

## Consequences

- The wire format and the registration record encoding differ from `@serenity-kit/opaque` 1.x: registrations made
  before the switch stopped working and those accounts had to register again (acceptable with no real users yet, as
  in ADR 0001).
- D1 and D2 broke every registration once more, in one release: new server secrets (48 bytes each), and every
  existing account registers again (`docs/ops/deploy.md`).
- The server's OPAQUE secrets are `OPAQUE_OPRF_SEED` and `OPAQUE_AKE_PRIVATE_KEY`, generated once with
  `apps/server/scripts/opaque-cf-bootstrap.ts`; changing either invalidates every registration (`docs/ops/deploy.md`).
- `OpaqueServer` keeps no per-request state: the handshake's `expected` value goes from `authInit` to
  `authFinish` through Redis (`login:<attemptId>`), so one shared instance serves every request.
- opaque-ts takes the OPAQUE password as a base64 string for each login, which JavaScript can't wipe
  (`docs/security/threat-model-inputs.md`).
