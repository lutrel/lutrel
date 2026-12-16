# Security Policy

Lutrel is a password manager. Security reports are taken seriously even though the project is in an early, unaudited state.

## Reporting a vulnerability

**Do not open a public GitHub issue.** Report privately by email:

**`security@lutrel.com`**

Please include:

- A description of the issue and its impact.
- Reproduction steps (commands, requests, code snippets).
- Affected component (`apps/web`, `apps/server`, `apps/mobile`, `packages/crypto`, etc.) and the commit hash you tested against.
- Any logs, screenshots, or proof-of-concept code.

If you'd like to encrypt the report, ask in your first message and a PGP key will be shared.

## What to expect

- Acknowledgment within **7 days**, best-effort.
- Coordinated disclosure: please give a reasonable window to ship a fix before publishing details.
- Credit in the release notes once a fix lands, if you want it.

## Project status — read this first

Lutrel is an **early prototype**. The cryptographic stack has **not been audited**. Do not store real passwords with it yet.

That said, reports about the following are very welcome:

### In scope

- Flaws in the OPAQUE registration/login flow (`@cloudflare/opaque-ts` usage).
- Issues in the key hierarchy (Argon2id KEK derivation, vault key wrapping, recovery key handling).
- Bugs in HMAC-signed request authentication (replay protection, signature verification — see `apps/server/src/auth/auth-middleware.ts`).
- Plaintext leakage of secrets to the server, logs, or persistent storage on the client.
- Bypasses of `protectedProcedure` on tRPC routes.
- Email encryption / hashing flaws (`packages/crypto`).
- Dependency vulnerabilities with a direct exploit path through this codebase.

### Out of scope

- Misconfiguration of a self-hosted deployment (e.g. running with default secrets, exposing Redis to the public internet).
- Issues that require physical access to an unlocked device.
- Social engineering of project maintainers.
- Findings from automated scanners without a working reproducer.
- Anything that requires modifying the local client first (this is a client-side app — local code is implicitly trusted by its user).

## Known limitations

These are documented gaps, not vulnerabilities:

- Account recovery requires the recovery key shown at registration. The server stores only `SHA-256(HKDF(recoveryKey, "recovery-auth"))` as a verifier, never the key; recovery rotates the key and revokes all sessions. Accounts registered before the verifier existed cannot recover and must re-register.
- Open SSE subscriptions are not closed when sessions are revoked (they stop at the next reconnect).
- No master-password change and no way to list or revoke sessions on other devices.
- Rotating the OPAQUE secrets (`OPAQUE_OPRF_SEED`, `OPAQUE_AKE_PRIVATE_KEY`) invalidates every existing registration; rotating `SERVER_DATA_KEY` breaks email lookup. This is by design.
