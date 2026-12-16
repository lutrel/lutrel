# ADR 0005 — Per-IP rate limit: one bucket per call class

- **Status:** Accepted
- **Date:** 2026-12-14
- **Tracking:** PB-170, commit `c9d5c32b`

## Context

The server limits requests per IP with `@fastify/rate-limit` (`apps/server/src/rate-limit.ts`). Before PB-170 every
`login.*`, `register.*` and `recovery.*` path allowed 10 a minute and everything else 100, but the plugin keeps one
counter per key and the key was only `req.ip`. So all requests of an IP shared one count, and the lower `max` of the
login paths applied to it.

Touch ID unlock (ADR 0004) calls `login.startDeviceLogin` ahead of the click, again after each failed try and on each
remount, then `login.finishDeviceLogin`. Together with password logins and sync, a few unlocks in a minute ran into
429 (`LoginThrottledError`) and the vault opened offline.

## Decision

Three buckets, each with its own counter (`RATE_LIMITS`, a minute, per IP):

| Bucket        | Calls                                                             | Limit |
| ------------- | ----------------------------------------------------------------- | ----- |
| `auth`        | other `login.*`, `register.*`, `recovery.*`                       | 10    |
| `deviceLogin` | `login.startDeviceLogin`, `login.finishDeviceLogin` (exact match) | 30    |
| `general`     | everything else                                                   | 100   |

- The key is `<bucket>:<ip>`: the bucket must be part of it, because `max` alone doesn't separate counters.
- Device logins get the higher limit because they are no password guesses: they need a valid credential and a
  signature. The unlock screen's prepare-ahead calls are legitimate traffic. The client also reuses a prepared
  device login for the same credential, so one unlock costs about two requests.
- A path that only starts like a device-login call (`login.startDeviceLoginX`) stays in `auth`.
- No per-account throttle is added: a device login needs a valid credential and a signature.

Rejected alternatives:

- Raising the one `login.*` limit: weakens the password-guess limit for no reason.
- Exempting device logins from the limit: an unthrottled endpoint that does signature checks and database reads.
- Fixing only the client (fewer `startDeviceLogin` calls): shared counters would still let sync traffic eat the login
  allowance.

## Consequences

- Password logins keep the 10 a minute limit; sync and other calls no longer count against it.
- `rate_limited_total{limiter="ip"}` counts refusals of all three buckets under one label. Add a bucket label if
  monitoring needs to tell them apart.
- A new call class with its own limit needs a bucket in `rate-limit.ts` and a test in `rate-limit.test.ts`.
- Behind a proxy every client shares one IP unless `TRUST_PROXY` is set (`apps/server/CLAUDE.md`).
- The limits are stated in `docs/architecture/auth.md` and `apps/server/CLAUDE.md`.
