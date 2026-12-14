# apps/server

Server-specific guidance. Cross-cutting rules are in the root `AGENTS.md`; the login, recovery, sync and sharing
flows (client + server) are in `docs/architecture/`.

## Request Authentication

Authenticated requests use HMAC-signed headers (no cookies):

- `x-session-id` — session identifier
- `x-timestamp` — Unix timestamp in ms, 13 digits (anything else, or >5 min off, is rejected)
- `x-nonce` — random UUID, claimed once in Redis (replay protection)
- `x-signature` — HMAC-SHA256 of `(type, path, timestamp, nonce, input)` using the `authKey`

The `protectedProcedure` middleware in `apps/server/src/auth/auth-middleware.ts` validates these headers on every protected tRPC call.
SSE subscriptions (no headers possible) send the same four values as tRPC `connectionParams`, signed over the fixed
path `SUBSCRIPTION_SIGNATURE_PATH` with empty input; they don't extend the session TTL. A record stream ends on a
sign-out from elsewhere (`signedOut` event), on logout / expiry (`deleteSession` → `emitSessionEnded`, plus a
re-check every `STREAM_SESSION_RECHECK_MS` for other instances and TTL expiry); at most
`MAX_RECORD_STREAMS_PER_USER` per user and instance (TOO_MANY_REQUESTS). A login past `MAX_SESSIONS_PER_USER` signs
out the user's least recently active sessions. `freshAuthProcedure` additionally
requires an OPAQUE login ≤ 5 min ago (used for key changes; a device login never counts). Key sets are versioned (`valid_from`/`valid_to`, one active
per user) — never `UPDATE` key material in place.

## tRPC Router Structure

`appRouter` (in `apps/server/src/router.ts`):

- `appConfig` → `appConfigRouter` (getConfig — public)
- `clientError` → `clientErrorRouter` (report — public crash counter, input is strict enums; send — public opt-in error report, ADR 0003; see `docs/ops/monitoring.md`)
- `login` → `loginRouter` (startLogin, finishLogin, startDeviceLogin, finishDeviceLogin, verifySecondFactor, logout)
- `register` → `registrationRouter` (startRegistration, finishRegistration)
- `recovery` → `recoveryRouter` (startRecovery, finishRecovery — public)
- `record` → `recordRouter` (sync, push, onRecordChange SSE; no history call: clients read versions from the device) — `verifiedProcedure`, the SSE `verifiedSubscriptionProcedure`
- `vault` → `vaultRouter` (list, create, updateMeta, rotateKey, delete — owner only, never the personal vault; sharing:
  invite, invitations, acceptKey, declineInvite, members, setMemberRole, removeMember, leave, transferOwnership) — `verifiedProcedure`
- `session` → `sessionRouter` (list, revoke, revokeOthers — the signed-in devices; listed by a hash of the session id, never the id;
  a revoked device locks: `signedout:<sessionId>` marker, see Session modes in `docs/architecture/auth.md`) — `protectedProcedure`. UI: `useSessions`, web Settings → Devices & activity (`SessionsSettings`),
  mobile Settings (`SessionsSection`)
- `activity` → `activityRouter` (list — the account's security log, `account_events`, see Account activity in
  `docs/architecture/auth.md`) — `protectedProcedure`. Record a new event type with `recordAccountEvent` / `recordAction`
- `user` → `userRouter` (heartbeat, emailVerificationStatus, sendVerificationCode, verifyEmail, rekeyPasswordKeys, startPasswordChange, finishPasswordChange, deleteAccount, publicKey — another user's public key by email, a verified-only mutation, 60 an hour shared with `vault.invite`;
  registerDeviceCredential, linkDeviceCredential, removeDeviceCredential (biometric device login: web and extension WebAuthn, desktop Touch ID device key, ADR 0004);
  two-factor: twoFactorStatus, startTotpEnrollment, confirmTotp, disableTotp, regenerateBackupCodes)

Per-IP rate limit (`src/rate-limit.ts`, `RATE_LIMITS`, a minute, a counter per bucket): `login.startDeviceLogin` /
`login.finishDeviceLogin` 30, the other `login.*` / `register.*` / `recovery.*` calls 10 (password guesses), everything
else 100. The bucket is part of the key: `@fastify/rate-limit` keeps one counter per key, whatever `max` says.

tRPC batching is off (`allowBatching: false`, `src/trpc-options.ts`): the per-IP rate limit counts HTTP requests, and a
batch would run many calls in one. Clients use `httpLink`, never `httpBatchLink`.

A session of a disabled account (Admin CLI below) is refused with FORBIDDEN `ACCOUNT_DISABLED` after its signature checked
out (`userdisabled:<userId>` in Redis, read with the session).

All procedures chain: `publicProcedure` → `loggedProcedure` → `protectedProcedure` (→ `freshAuthProcedure` for key changes,
→ `verifiedProcedure` for sync and sharing: FORBIDDEN `email_unverified` until the email is verified, see Email verification
in `docs/architecture/auth.md`; once verified, the Redis key `emailverified:<userId>` answers with the session read instead of Postgres)

Ops routes (`apps/server/src/health.ts`, on their own Fastify instance `opsServer` listening on `OPS_PORT`, never
on the public `PORT`):
`GET /health` (Postgres `select 1` + Redis `PING`, 200 / 503; the compose healthchecks) and `GET /metrics`
(Prometheus, `@prometheus-io/client` registry in `src/metrics.ts`; `loggedProcedure`, which every procedure builds on, records each call;
domain counters for logins, auth failures, recovery, rate limits and email verification, plus the `lutrel_active_users`
gauge from per-day Redis HyperLogLogs (`src/active-users.ts`); labels never a user / vault / email / IP).
The public listener has one narrow probe for the status page, `GET <PREFIX>/health` (`registerPublicHealthRoute`: Postgres
`select 1`, cached 5 s, plain `ok` / `not ok`, 200 / 503, no rate limit, no details).
In prod the host's monitoring stack scrapes them over the external `lutrel_metrics_network` (alias `lutrel-server`); dashboards
and alerts live in that stack's repo, see `docs/ops/monitoring.md`.

Logging: pino options in `src/log-options.ts` (redact paths, request serializer without query string, client IP cut to
/24 or /48); `log-options.test.ts` checks the redaction. A new secret field in a logged object goes into `SECRET_KEYS`.
An `INTERNAL_SERVER_ERROR` reaches the client as a constant message (`errorFormatter`, `src/trpc.ts`). Every logged `err`
goes through `loggableError` (`src/util/loggable-error.ts`: type, code, message, stack frames along the cause chain, no
other fields), which drops every message once a database error is in the chain: a failed query's holds the SQL and its
params. Zod integers stored in an int4 column are `z.int32()`, so an out-of-range value is a 400, not a failed query.

## Admin CLI

`scripts/admin.ts` (commands in `src/admin/cli.ts`, the work in `src/admin/users.ts`) manages a running server from
its container: `docker compose … exec server bun apps/server/scripts/admin.ts <command>`; locally `pnpm --filter server
admin <command>` (`invite` is `admin invite create`). No admin API, no admin UI. Commands: `users count | list |
find --email | disable <id> | enable <id> | delete <id> [--force]`, `invite create [--email] [--ttl] [--url] | list |
revoke <id>`; usage and operator notes in `docs/ops/deploy.md` (Admin CLI). Output never holds an email or a session
id. Disable, enable and delete write a pino-shaped JSON line to stderr (`admin.*`) and, while the user exists, an
`account_events` entry (`account_disabled` / `account_enabled`, `ADMIN_ACCOUNT_EVENT_TYPES`); invite create /
revoke log only.

- **Disable** sets `users.disabledAt` and `userdisabled:<userId>`, then `revokeUserSessions` (sessions signed out, record
  streams get `signedOut`). `finishLogin`, `finishDeviceLogin`, `verifySecondFactor`, `startRecovery` and
  `finishRecovery` refuse with FORBIDDEN `ACCOUNT_DISABLED`, always after the password / credential / recovery proof,
  so an unproven caller can't tell a disabled account from any other. Data and shared vaults stay. **Enable** clears
  both.
- **Delete** is `deleteAccount` plus `endDeletedUserSessions`; `--force` first makes the longest-standing other active
  member owner of each vault `SOLE_OWNER` names (no quota check, like a leave).
- **Invites**: `invite:<sha256 of code>` → `{email?, id, expiresAt}`, `inviteid:<id>` → that hash (both with the
  invite's TTL), and the `invites` sorted set of ids by expiry; `listInvites` drops expired and redeemed members,
  `consumeInvite` and `revokeInvite` delete all three.

## Environment Variables

Server (`apps/server/.env`, git-ignored): dev config, loaded by Bun (`dev`, `admin`, `invite`) and by `@repo/db`.
`pnpm setup:env` (`scripts/setup-env.ts`) creates it from `.env.example` with fresh `OPAQUE_*` / `SERVER_DATA_KEY`
values; it refuses to overwrite an existing `.env`. New OPAQUE secrets invalidate every dev registration:
`pnpm db:reset:hard && pnpm db:seed`. A new variable goes into `.env.example` too (`src/env-example.test.ts` fails
when they differ). Tests don't need the file (`global-setup.ts` sets the secrets). Production uses `.env.production`
on the deploy host, not this file: never reuse the dev secrets there; generate fresh ones.

Startup fails on a bad config: `src/env.ts` (`serverEnv`, one Zod schema, imported first by `server.ts` / `opaque.ts`)
validates the OPAQUE secrets, `PREFIX`, `TRUST_PROXY`, `CORS_ORIGIN` and `EXTENSION_ORIGINS` (parsed by `util/allowed-origins.ts`) and
`STORAGE_QUOTA_MB` / `KEY_SET_RETENTION_DAYS`; `@repo/db` throws without `DATABASE_URL`. Read a new server env var through `serverEnv`.

- `DATABASE_URL` — PostgreSQL connection string (required; `@repo/db` reads `apps/server/.env` only outside production).
  Deployed (prod, E2E compose) it is `lutrel_app`, data access only; migrations run before as the owner
  (`packages/db/migrate.ts`, see `packages/db/CLAUDE.md`)
- `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` (`requirepass`; required by `docker-compose.prod.yml`, empty = no auth)
- `OPAQUE_OPRF_SEED`, `OPAQUE_AKE_PRIVATE_KEY` — OPAQUE server secrets, base64 of 32 bytes each (generate with `bun apps/server/scripts/opaque-cf-bootstrap.ts`; must be stable)
- `SERVER_DATA_KEY` (old name `OPAQUE_SERVER_SETUP`, read as fallback for one release) — key for email hashing, email-at-rest, TOTP secret and backup-code keys (must be stable;
  ≥ 32 bytes, `openssl rand -base64 32`; the key is the string's UTF-8 bytes as given, never trimmed or decoded)
- `REGISTRATION_DISABLED` — `true` requires an invite (`admin.ts invite create`, see Admin CLI below)
- `SMTP_URL` (e.g. `smtps://user:pass@smtp.example.com`), `MAIL_FROM` — mail for email verification codes; unset = no
  verification (every account counts as verified). Dev: Mailpit from `pnpm db:up`, `SMTP_URL=smtp://localhost:1025`
  (UI on :8025); prod: Stalwart or any SMTP relay, see `docs/ops/email.md`
- `STORAGE_QUOTA_MB` — storage per vault owner (default 100), see `docs/architecture/vaults-and-sync.md`
- `KEY_SET_RETENTION_DAYS` — days a closed key set is kept before the hourly purge deletes it (default 14, `0` = next run), see Password change in `docs/architecture/auth.md`
- `CORS_ORIGIN` — exact web origins, comma-separated (`util/allowed-origins.ts`: CORS + the WebAuthn origin check); required in production, unset in dev = localhost 5173 / 4173 / 8080,
  `http://127.0.0.1:1430` and `tauri://localhost`. `tauri://localhost` (`DESKTOP_ORIGIN`) is the desktop app
  (`apps/desktop`): the only non-HTTP origin allowed, CORS only, never a WebAuthn origin or the extension's rpId
  host. List the web origin first: `invite create` and `EXTENSION_RP_ID` default to the first one
- `EXTENSION_ORIGINS`, `EXTENSION_RP_ID` — the browser extension's origins (`chrome-extension://<id>`,
  `moz-extension://<sha256 of the gecko id, a–p>`, comma-separated) and the web app's host its WebAuthn prompt
  uses as rpId (default the first `CORS_ORIGIN`'s host, must be one of them): `webAuthnOrigins` in
  `util/allowed-origins.ts`, device login only, never CORS. Unset = no extension device login
- `PREFIX` — tRPC mount path (e.g. `/trpc`); required in production (the web Caddy forwards only `/trpc/*`)
- `HOST` / `PORT` (default `0.0.0.0` / 3000) — the tRPC listener; `OPS_HOST` (default `HOST`) / `OPS_PORT` (default 3001)
  — `/health` and `/metrics`
- `APP_VERSION` (the release tag, set by the image build), `CLIENT_VERSIONS` (comma-separated, e.g. mobile releases
  still in use) — the only versions `clientError.report` labels as themselves; any other counts as `other`
- `TRUST_PROXY` — proxy IPs/CIDRs or proxy-addr names, never a hop count; unset in production logs
  `config.trust_proxy_unset` (behind a proxy every client would share one rate-limit bucket)
- `MAILS_PER_HOUR` (default 500), `MAILS_PER_DOMAIN_PER_HOUR` (default 50) — caps on verification mails, server-wide and
  per recipient domain (registration mails any address); see Email verification in `docs/architecture/auth.md`
- `RATE_LIMIT_DISABLED`, `LOG_LEVEL`

CORS sends no `Access-Control-Allow-Credentials`: there are no cookies, and the client fetches without credentials.
