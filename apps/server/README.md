# @repo/server

Backend for [Lutrel](../../README.md). Fastify 5 + tRPC 11, runs on Bun.

## Stack

- **Fastify 5** HTTP server
- **tRPC 11** for the API
- **Bun** runtime (watch mode via `bun --watch`)
- **Drizzle ORM** (1.0 beta) against PostgreSQL 19
- **Redis 7** for session storage and OPAQUE login-state
- **OPAQUE** via `@cloudflare/opaque-ts`

## Routers

Defined in [`src/router.ts`](./src/router.ts):

| Router     | Purpose                                                     |
| ---------- | ----------------------------------------------------------- |
| `login`    | `startLogin`, `finishLogin` (OPAQUE protocol)               |
| `register` | `startRegistration`, `finishRegistration` (OPAQUE protocol) |
| `entry`    | `all`, `getById`, `update`, plus sync subscriptions         |
| `user`     | User-scoped operations                                      |

Procedure chain: `publicProcedure` → `loggedProcedure` → `protectedProcedure`.

`protectedProcedure` (see [`src/auth/authMiddleware.ts`](./src/auth/authMiddleware.ts)) validates per-request HMAC headers:

- `x-session-id` — session identifier
- `x-timestamp` — Unix timestamp; requests older than 5 min are rejected (replay window)
- `x-signature` — HMAC-SHA256 of `(type, path, timestamp, input)` keyed with the session's `authKey`

No cookies. The client signs every request from material derived during login.

## Health and metrics

Served on their own listener, `OPS_PORT` (default 3001), never on `PORT`, which the public proxy forwards to:

- `GET /health` — `200 {"status":"ok","checks":{"db":"ok","redis":"ok"}}`, or `503` with the failing dependency (`select 1` / `PING`, 2 s timeout each; error details go to the log only). Used by the compose healthchecks.
- Public listener: `GET <PREFIX>/health` (e.g. `/trpc/health`) — `200 ok` or `503 not ok` (plain text) from one `select 1`, for the public status page.
- `GET /metrics` — Prometheus text: `lutrel_dependency_up{dependency}`, `lutrel_trpc_requests_total{path,type,code}`, `lutrel_trpc_request_duration_seconds{path,type}` and the default process metrics (`lutrel_process_*`, `lutrel_nodejs_*`).

## Env vars

`.env` in this directory is git-ignored: `pnpm setup:env` (repo root) creates it from `.env.example` with fresh dev
secrets; Bun loads it. Details: `CLAUDE.md` in this directory.

| Var                   | Purpose                                                                                                                     |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`        | PostgreSQL connection string                                                                                                |
| `REDIS_HOST`          | Redis hostname                                                                                                              |
| `REDIS_PORT`          | Redis port                                                                                                                  |
| `REDIS_PASSWORD`      | Redis `requirepass`; empty = no auth. Required in production: Redis holds live session `authKey`s.                          |
| `CORS_ORIGIN`         | Exact web origin(s), comma-separated: CORS and the WebAuthn origin check. Also `tauri://localhost`, the desktop app (CORS only). Required in production; unset in dev = localhost 5173 / 4173 / 8080, `http://127.0.0.1:1430` and `tauri://localhost`. |
| `EXTENSION_ORIGINS`   | The browser extension's origins (`chrome-extension://<id>`, `moz-extension://<sha256 of the gecko id, a–p>`), comma-separated: its Touch ID device login (WebAuthn only, not CORS). Unset = none. |
| `EXTENSION_RP_ID`     | The web app's host the extension prompts for (its `EXTENSION_WEB_URL`); default the first `CORS_ORIGIN`'s host, must be one of their hosts. |
| `SERVER_DATA_KEY` | at least 32 bytes of random (`openssl rand -base64 32`); the server refuses to start otherwise. **Effectively the master key — rotating breaks email lookup.** Generate once, keep stable. |

## Dev

```bash
pnpm --filter server dev
```

Make sure Postgres + Redis are up (`pnpm db:up` from repo root) and migrations have run (`pnpm db:migrate`).

## Inviting users

With `REGISTRATION_DISABLED=true` (the prod default) sign-up needs a single-use invite. Mint one on the server with the
admin CLI (`scripts/admin.ts`, every command: `docs/ops/deploy.md`, Admin CLI):

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production exec server \
  bun apps/server/scripts/admin.ts invite create --email alice@example.com
# https://<host>/create?invite=...
# Invite <id>: single use, expires <ISO date>, only for the given email
```

Flags: `--email` (optional, binds invite to that address), `--ttl <hours>` (default 24), `--url <base>` (default: the first `$CORS_ORIGIN`). Locally: `pnpm --filter server invite -- --url http://localhost:5173`. `invite list` shows the open ones,
`invite revoke <id>` withdraws one.

The invitee registers in the web app as usual — OPAQUE and key derivation run on their device, so the server never sees the password or recovery key. Redis stores only a SHA-256 of the code.

## Tests

```bash
pnpm --filter server test               # unit
pnpm --filter server test:integration   # integration (hits real Postgres + Redis)
```

Integration tests cover the full OPAQUE flow, session lifecycle, replay protection, record sync, and email encryption invariants.

## Encrypted-at-rest fields

- **Email**: stored as XChaCha20-Poly1305 ciphertext + HMAC-SHA256 lookup hash (server-key derived). Never as plaintext.
- **Account key**: stored wrapped twice — once by `serverKEK` (derived on the client from OPAQUE's `export_key`, ADR 0007), once by `recoveryKEK` (derived from the recovery key the client generated). Server cannot unwrap either.
