# ADR 0007 — The server's copy of the account key is wrapped with OPAQUE's export key

- **Status:** Accepted
- **Date:** 2026-12-18
- **Tracking:** PB-217 (builds on ADR 0002, amends ADR 0001 D10)

## Context

The account key is wrapped once by the password KEK (`Argon2id(password)`), and the same wrap is stored on the server
and on every device. The server hands it out only after a full login, but a copy of the database needs no login: the
wrap, its salt and its Argon2 params are all there, so each password guess costs one Argon2id run.

The OPAQUE record in the same database doesn't have this weakness. Testing a guess against it needs the OPRF output,
and with it `OPAQUE_OPRF_SEED`, which is in the server's environment and not in the database. The wrap next to it
undoes that protection.

OPAQUE (RFC 9807) gives the client an `export_key` at registration and at each login with the same registration. It
depends on the password and the OPRF, and the server never learns it. We don't use it today.

Lutrel has no users yet, so the format can change without a migration.

## Decision

### D1 — Two wraps instead of one shared wrap

```
export_key ──HKDF──► serverKEK   ──wrap──► accountKey   (server only)
password ──Argon2id──► passwordKEK ──wrap──► accountKey   (this device only)
```

- **Server wrap.** `serverKEK = HKDF(export_key, "lutrel/server-account-key/v1")`, XChaCha20-Poly1305 with the same
  string as AAD, so neither wrap can be taken for the other. The server stores no Argon2 params or salt any more.
- **Device wrap.** As today, but made by each device with its own salt and calibrated params, and never uploaded.
  It is what makes offline unlock possible: `export_key` can't be computed without the server.
- `export_key` is never stored, sent or logged. It is wiped once the server wrap is opened or made, and on every
  failed or cancelled login, including while the second factor is asked for.
- The recovery wrap, vault keys, sharing keypair, biometric wraps and `local` profiles don't change.

### D2 — The record and the server wrap change together

Each registration gives a new `export_key`, even for the same password, because the envelope nonce is random. A
record stored without its matching wrap would leave an account that can log in but not open its vault. Registration,
password change and recovery therefore replace both in one transaction, and no call replaces only one of them.

### D3 — What each flow does

| Flow | Server wrap | Device wrap |
| --- | --- | --- |
| Registration, linking a local vault | made from the registration's `export_key` | registration: made by the login that follows; linking keeps the existing one |
| Login on a new device | opened with the login's `export_key` | made from the typed password |
| Offline unlock | not used | opened with the password |
| Reconnect (kept OPAQUE password) | opened and compared with the unlocked account key | unchanged |
| Device login (WebAuthn, Touch ID) | not sent: there is no `export_key` | unchanged |
| Password change | remade from the new registration | remade from the new password |
| Recovery through the server | remade from the new registration | made at the next login |
| Recovery started offline | made when the reset reaches the server | remade on the device at once |

> **Amended 2026-12-19** (implementation): registration makes no device wrap itself. It stores nothing on the device,
> and the sign-in that follows it makes one like any login on a new device. Offline unlock therefore works after that
> first sign-in, as it did before.

- **A device wrap is replaced only by one this device made** from a typed password, after a login with that password
  opened the server wrap to the same account key. `verifyServerKeyring` still checks the vault keys and the keypair.
- **Password changed elsewhere.** The old device wrap still opens offline with the old password, as today. The next
  online unlock with the new password replaces it. That also drops the quick unlocks, which the extension currently
  decides by seeing a new password wrap from the server.
> **Amended 2026-12-19** (implementation): one more case replaces the device wrap. When a password change got no answer
> from the server, the device keeps the wrap it made for it in memory, next to the OPAQUE password it belongs to. A
> reconnect with exactly that OPAQUE password stores it, after the same check of the server wrap.

- **Offline reset.** The pending recovery holds the old recovery key's proof and the new recovery wrap, but no server
  wrap. The client adds it when the reset is sent, while the vault is unlocked.
- **Argon2 floor rekey** happens on the device only, and `user.rekeyPasswordKeys` is removed.

### D4 — No second Argon2id in the server wrap

`export_key` already went through OPAQUE's Argon2id KSF (64 MiB, 3 passes, ADR 0002 D2). Mixing in the password KEK
too would add nothing: an attacker with the database and the OPRF seed can test guesses against the OPAQUE record at
the KSF's cost, whatever the wrap costs.

### D5 — Clean break

The schemas take only the new format. Existing accounts register again.

## What this protects against

| Attacker has | Before | After |
| --- | --- | --- |
| Database only (leaked dump, SQL injection) | offline guessing | no offline guessing of the master password |
| Database and OPRF seed (host compromise) | offline guessing | offline guessing, at the KSF's cost |
| A device's profile database | offline guessing | offline guessing |
| The old database and an old password | opens the wrap | needs the OPRF seed as well |

The gain depends on the OPRF seed staying out of the place the database leaks from. The pre-deploy `pg_dump`s lie on
the same host as `.env.production`, so a host compromise yields both. Off-host backups of the two must be kept apart.

## Rejected

- **Encrypting the wrap column with a server key.** It is a much smaller change and covers a leaked database equally
  well. But the server would still handle a wrap that can be guessed against, so a logged response or a
  TLS-terminating proxy exposes it, and it adds another server secret. With `export_key` the wrap is useless
  to whoever sees it, and the secret it rests on already exists.
- **`export_key` for the device wrap too.** It would end offline unlock (ADR 0001 D2).
- **Keeping the shared password wrap on the server as a fallback.** It would keep the weakness this ADR removes.
- **A secret key the user carries to each new device.** It protects even when the OPRF seed leaks, but costs users
  an extra step and one more thing to lose. It is a separate decision, and this ADR doesn't stand in its way.

## Consequences

- **The OPRF seed matters more.** Losing it already breaks every login. Now the server wraps are lost with it, and
  only a device's own wrap or the recovery key opens the account key. `docs/ops/deploy.md` must say so.
- Closed key sets (kept `KEY_SET_RETENTION_DAYS`) hold a server wrap whose OPAQUE record was replaced, so the old
  password no longer opens it. A rollback by hand needs the old record from a backup, or the old recovery key.
- Devices no longer share Argon2 params, so each can use the strongest set it can afford.
- The number of Argon2id runs at a login stays at two: the KSF, and the device wrap.
- `keys.passwordKekParams` and `keys.passwordKekSalt` are dropped. `passwordKeySchema` describes the device wrap only.
- A successor to OPAQUE must offer an equivalent of `export_key`.

## Tests

- The database contents plus the right master password don't open the account key without the OPRF seed.
- Neither `export_key` nor the device wrap appears in a request, the database, Redis or the logs
  (`no-secret-leak.int.test.ts`).
- A failed password change or recovery leaves the old record and the old server wrap, and both still work.
- An offline reset, finished later, can be opened on a second device with the new password.
- Offline unlock works after registration, login on a new device, a password change and linking.
- A server wrap that opens to another account key never replaces anything on the device.
