# Deployment Guide

## Docker Compose (Production)

Stack (`docker-compose.prod.yml`): Caddy (web) + Fastify/Bun (server) + PostgreSQL + Redis, behind a host
reverse proxy that terminates TLS. Optional: a bundled Stalwart mail server (`docs/ops/email.md`).

### Prerequisites

- Docker + Docker Compose
- Access to the `ghcr.io` images (or build them locally)
- A host Caddy running [caddy-docker-proxy](https://github.com/lucaslorentz/caddy-docker-proxy): the `web` service
  publishes no port and is routed by its `caddy` labels. Another proxy works too, but then you route to `web:8080`
  on `caddy_network` yourself.
- The external networks the stack joins:

  ```bash
  docker network create caddy_network            # host proxy -> web
  docker network create mail_network             # server -> SMTP relay
  docker network create lutrel_metrics_network  # monitoring -> server :3001 (docs/ops/monitoring.md)
  ```

### Steps

**1. Copy the example env file**

```bash
cp .env.production.example .env.production
```

**2. Generate the secrets** (once; back them up offline, see [Backups](#backups))

```bash
bun apps/server/scripts/opaque-cf-bootstrap.ts   # OPAQUE_OPRF_SEED, OPAQUE_AKE_PRIVATE_KEY
openssl rand -base64 32                          # SERVER_DATA_KEY
openssl rand -hex 32                             # POSTGRES_PASSWORD, POSTGRES_APP_PASSWORD, REDIS_PASSWORD (one each)
```

**Never rotate the `OPAQUE_*` values**: losing or changing any of them invalidates every account. Never reuse the
dev values from your local `apps/server/.env`.

**3. Fill in `.env.production`**

See [Environment Variables](#environment-variables) below.

**4. Deploy**

Migrations run as their own step, as the database owner, before the server starts
(this is what `infra/deploy/remote-deploy.sh` does on every release):

```bash
compose() { docker compose -f docker-compose.prod.yml --env-file .env.production "$@"; }
compose pull
compose up -d --wait postgres
compose run --rm migrate        # schema as `lutrel`, (re)grants `lutrel_app`
compose up -d --remove-orphans --wait
```

The server itself connects as `lutrel_app` (data access only) and never migrates.

### Releases and rollback

CI (`.github/workflows/release.yml`) pipes `infra/deploy/remote-deploy.sh` over SSH to the deploy host. It needs
`DEPLOY_PATH` and `IMAGE_TAG`; CI also sets `WEB_DIGEST` and `SERVER_DIGEST` (without them the tag is pulled as is).
In order:

1. Pulls the images, then takes a `pg_dump` of the running database (see [Backups](#backups)).
2. Runs the migrations (`migrate` service). A failure here stops the deploy and leaves the old release running untouched.
3. Rolls out the new images and waits for the stack to become healthy. On success it records the release in
   `.deployed-tag` and `.deployed-digests`.
4. If the stack doesn't become healthy, it prints the server's last log lines and rolls back to the previously
   deployed images (by digest, or by tag for a release deployed before digests were recorded). The deploy still fails.

The rollback restores the old images only, not the database. If the failed release applied a migration the old server
can't handle, restore the pre-deploy backup.

### Backups

`infra/deploy/remote-deploy.sh` takes a `pg_dump` before each migrate step (kept on the host, last 10). That is not an
off-site backup. Back up `.env.production` separately: a database without its `OPAQUE_*` secrets is useless.

### Admin CLI

Users and invites are managed from inside the server container. There is no admin API or UI:

```bash
compose() { docker compose -f docker-compose.prod.yml --env-file .env.production "$@"; }
admin() { compose exec server bun apps/server/scripts/admin.ts "$@"; }
admin help
```

| Command | What it does |
|---|---|
| `users count` | Total, verified and disabled accounts. |
| `users list` | One line per account: id, created, email verified, disabled since, last activity (newest live session, `–` without one), vaults it is an active member of. |
| `users find --email <addr>` | The account of this email (looked up by its keyed hash, `SERVER_DATA_KEY`), or `not found`. |
| `users disable <id>` | Blocks the account: every session and open record stream ends now, and login, device login, recovery and every request are refused (FORBIDDEN `account_disabled`, shown only once the password or recovery key was right). Data and shared vaults stay. |
| `users enable <id>` | Lifts the block; the user signs in again. |
| `users delete <id> [--force]` | Deletes the account for good, as the user's own deletion does. A user who is the only owner of a shared vault with other members is refused and the vaults are printed; `--force` first makes the longest-standing other member owner of each. |
| `invite create [--email <addr>] [--ttl <hours>] [--url <base>]` | Prints a single-use registration link (base: `--url`, default the first `CORS_ORIGIN`) and the invite's id. `--email` binds it to that address, `--ttl` defaults to 24 hours. The invitee creates the account in the web app: OPAQUE and the recovery key run on their device, so the server can't create accounts itself. |
| `invite list` | Open invites: id, whether bound to an email (`bound` / `any`), expiry. Expired and used ones don't show. |
| `invite revoke <id>` | Deletes an open invite; it can't be redeemed any more. |

Nothing prints an email or a session id. Disable, enable and delete each record an entry in the user's activity log
(while the account exists; the user sees "disabled by the administrator") and, like invite create and revoke, write a
JSON log line (`admin.*`) to stderr. Those lines go to the terminal that ran the command, not to the server's log
stream: keep them if you need a record. Exit codes: `0` done, `1` refused or not found, `2` bad usage.

---

## Environment Variables

All variables go in `.env.production` (root of the repo). `.env.production.example` lists them with comments.

### Required

| Variable | Description |
|---|---|
| `GHCR_OWNER` | GitHub user or org (lowercase) that owns the `lutrel-web` / `lutrel-server` images on GHCR. |
| `PUBLIC_HOSTNAME` | Public hostname of the app, e.g. `pass.example.com`. The host Caddy routes it to the web container. |
| `LANDING_HOSTNAMES` | Hostnames of the landing page (`apps/landing`), comma-separated, e.g. `example.com, www.example.com`. Served by the web container on `:8081`, with the app's security headers. |
| `LEGACY_HOSTNAMES` | Former hostnames of the app, comma-separated: a 301 to `https://$PUBLIC_HOSTNAME` with the same path. Only `/sw.js` answers 200 with a worker that unregisters the old app's service worker (`infra/legacy-host/sw.js`, served on `:8082`): browsers drop a worker update that redirects, so the cached app would otherwise keep loading. Local vaults and passkeys of the old origin stay behind. |
| `POSTGRES_PASSWORD` | Password of the owner role `lutrel` (migrations). |
| `POSTGRES_APP_PASSWORD` | Password of `lutrel_app`, the server's data-only role (created by the migrate step). |
| `REDIS_PASSWORD` | Redis `requirepass`. Redis holds live session keys. No quotes or backslashes. |
| `OPAQUE_OPRF_SEED`, `OPAQUE_AKE_PRIVATE_KEY` | OPAQUE server secrets (`opaque-cf-bootstrap.ts`). Must stay stable. |
| `SERVER_DATA_KEY` | Key for email hashing, email at rest, TOTP secrets and backup codes. Must stay stable. |

### Optional

| Variable | Default | Description |
|---|---|---|
| `IMAGE_TAG` | `latest` | Image tag to pull. CI sets it per release. |
| `WEB_DIGEST`, `SERVER_DIGEST` | — | Pin the images by `sha256:…` digest (CI does). |
| `POSTGRES_DB` | `lutrel` | Database name. |
| `CORS_ORIGIN` | `https://$PUBLIC_HOSTNAME,tauri://localhost` | Exact web origin(s), comma-separated (CORS + WebAuthn origin check), web origin first. `tauri://localhost` is the desktop app (CORS only); drop it to keep desktop apps from syncing. |
| `EXTENSION_ORIGINS` | — | The browser extension's origins, comma-separated, for its Touch ID device login (WebAuthn only, not CORS): `chrome-extension://<store id>`; Firefox `moz-extension://niiigicjkicplfhejmcpaehhaagkogaicoinjealpndkelfpjnilhnbjbegecekj` (the SHA-256 of the gecko id `lutrel@lutrel.com`, each nibble as `a`–`p`). |
| `EXTENSION_RP_ID` | the first `CORS_ORIGIN`'s host | The web app's host the extension build prompts for (its `EXTENSION_WEB_URL`); must be the host of a `CORS_ORIGIN`. |
| `REGISTRATION_DISABLED` | `true` | `true` requires an invite (`admin.ts invite create`, see [Admin CLI](#admin-cli)). |
| `TRUST_PROXY` | `loopback,uniquelocal` | IPs/CIDRs or proxy-addr names of the proxies in front of the server. Never a hop count. |
| `SMTP_URL`, `MAIL_FROM` | — | SMTP for email verification codes. Unset = no verification. See `docs/ops/email.md`. |
| `LOG_LEVEL` | `info` | pino log level. |
| `CLIENT_VERSIONS` | — | Mobile releases still in use, comma-separated; crash reports from other versions count as `other`. |
| `COMPOSE_PROFILES`, `MAIL_HOSTNAME`, `STALWART_TAG` | — | Bundled Stalwart (profile `mail`), see `docs/ops/email.md`. |

### Set by the compose file

Don't put these in `.env.production`: `DATABASE_URL` (built from the passwords above), `REDIS_HOST`, `REDIS_PORT`,
`PREFIX=/trpc` (the web Caddy forwards only `/trpc/*`). All server variables: `apps/server/CLAUDE.md`.

---

## Architecture

```
Internet
   │
   ▼
[host Caddy / TLS]  ── caddy_network ──►  [web: Caddy :8080]  ($PUBLIC_HOSTNAME)
                                             ├── /trpc/*  ──► [server :3000] ◄──► [postgres] + [redis]
                                             └── /*       ──► static web files (SPA)
                    ── caddy_network ──►  [web: Caddy :8081]  ($LANDING_HOSTNAMES): landing page
                    $LEGACY_HOSTNAMES ──► 301 to https://$PUBLIC_HOSTNAME
                                          (/sw.js ──► [web: Caddy :8082]: unregisters the old worker)
[monitoring] ── lutrel_metrics_network ──►  [server :3001]  /health, /metrics
```

- **web** (Caddy) serves the pre-built React app and proxies `/trpc/*` to the server, and the landing page on `:8081`.
- **server** (Bun + Fastify + tRPC) handles the API on `:3000`; `/health` and `/metrics` are on `:3001` only (plus `/trpc/health` on `:3000`, a database check for the status page).
- **migrate** is a one-shot run of the server image (`profiles: [migrate]`).
- **postgres** stores accounts, key sets, vaults and every record version (`postgres_data` volume).
- **redis** stores login state and sessions (`redis_data` volume).
- Every container runs read-only, with `no-new-privileges` and all capabilities dropped except what the databases need.
