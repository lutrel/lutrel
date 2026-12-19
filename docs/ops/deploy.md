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

**Upgrading a server from before OPAQUE P-384** (ADR 0002 D1, D2): the release changes the OPAQUE suite and its
password hashing, so every existing registration stops working and the old 32-byte `OPAQUE_*` values fail startup.
Generate new ones with the command above. Every existing account must register again: have users export their
vaults first, delete the old accounts (Admin CLI `users delete`) or start from an empty database, then register and
import. Update every installed client (web, extension, desktop, mobile) in the same release: old clients and the new
server cannot talk, nor new clients and an old server.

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
2. If `.deployed-tag` names an earlier release, checks that the Postgres data volume holds a database (in a one-off
   container, before `postgres` is recreated) and, once `postgres` is up, that it has tables. If not, for example a
   new volume whose [upgrade](#upgrading-postgres-to-a-new-major-version) hasn't run, the deploy stops and leaves the
   old release running. A first deploy (no `.deployed-tag`) starts on the empty database.
3. Runs the migrations (`migrate` service). A failure here stops the deploy and leaves the old release running untouched.
4. Rolls out the new images and waits for the stack to become healthy. On success it records the release in
   `.deployed-tag` and `.deployed-digests`.
5. If the stack doesn't become healthy, it prints the server's last log lines and rolls back to the previously
   deployed images (by digest, or by tag for a release deployed before digests were recorded). The deploy still fails.

The rollback restores the old images only, not the database. If the failed release applied a migration the old server
can't handle, restore the pre-deploy backup.

### Backups

`infra/deploy/remote-deploy.sh` takes a `pg_dump` before each migrate step (kept on the host, last 10). That is not an
off-site backup. Back up `.env.production` as well: a database without its `OPAQUE_*` secrets is useless. Losing
`OPAQUE_OPRF_SEED` breaks every login and loses the server's copies of the account keys: only a device's own copy or
a recovery key then opens a vault.

**Keep the backup of `OPAQUE_OPRF_SEED` (`.env.production`) apart from the database backups**: another place, other
credentials, never in the same archive. Without the seed a leaked database allows no guessing of master passwords;
with both, it does ([ADR 0007](../adr/0007-export-key-server-wrap.md)).

### Upgrading Postgres to a new major version

A new major server refuses to start on the old data directory, so the upgrade is a dump and restore with downtime.
Since 18 the image keeps its data in `/var/lib/postgresql` (versioned subdirectory), so the compose file mounts a new
volume there (`postgres_data_19`) and leaves the old one (`postgres_data`, Postgres 17) untouched.

> **Do the upgrade before the release that ships `postgres:19-alpine`.** The release workflow copies
> `docker-compose.prod.yml` to the host; `infra/deploy/remote-deploy.sh` finds the `postgres_data_19` volume empty and
> stops (step 2 in [Releases and rollback](#releases-and-rollback)), so the release fails and the old one keeps
> running, now next to the new compose file. Don't tag a release with the Postgres 19 compose file until step 9 below
> has passed. The script's pre-deploy `pg_dump` is also skipped whenever `postgres` isn't running, so don't count on
> it as the backup for this.

Rehearse first: restore a copy of a dump into a throwaway `docker run postgres:19-alpine` mounted at
`/var/lib/postgresql` and check the row counts as in step 7.

On the host, in `$DEPLOY_PATH`, define `compose` so that it runs the deployed release (the images in
`docker-compose.prod.yml` default to `:latest` otherwise; the variables are read from the files that
`remote-deploy.sh` writes), and a count helper that prints every table's exact row count:

```bash
compose() {
  IMAGE_TAG=$(cat .deployed-tag 2>/dev/null || true) \
  WEB_DIGEST=$(sed -n 's/^web //p' .deployed-digests 2>/dev/null || true) \
  SERVER_DIGEST=$(sed -n 's/^server //p' .deployed-digests 2>/dev/null || true) \
  docker compose -f docker-compose.prod.yml --env-file .env.production "$@"
}
counts() {
  compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At' <<'SQL'
select table_name || ' ' || (xpath('/row/c/text()',
  query_to_xml(format('select count(*) as c from %I', table_name), false, true, '')))[1]::text
from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1;
SQL
}
```

1. Announce a window: monitoring scrapes `/health` and the status page shows the downtime.
2. Take an off-site backup: a fresh `pg_dump` copied off the host, and `.env.production` to a separate place (see
   [Backups](#backups)).
3. Stop the stack but keep the old database up: `compose stop web server` (and any other service using the
   database). Save the counts: `counts > ~/counts-pg17.txt`.
4. Dump everything (roles included) from the 17 container. The dump holds every user's data: write it with mode 600
   to a directory outside the repository checkout, next to `remote-deploy.sh`'s `backups/`:

   ```bash
   mkdir -p ~/pg-upgrade && (umask 077; compose exec -T postgres pg_dumpall -U lutrel | gzip > ~/pg-upgrade/pg17-dumpall.sql.gz)
   ls -l ~/pg-upgrade/pg17-dumpall.sql.gz   # -rw-------, not empty
   ```

5. Stop the old database (`compose stop postgres`; never delete `postgres_data`), then, from a workstation checkout
   of the change (not on the host), copy the 19 compose file over:
   `scp docker-compose.prod.yml <host>:<path>/` (`<path>` is `$DEPLOY_PATH`). Back on the host, start only the database.
   It initialises an empty cluster on `postgres_data_19`:

   ```bash
   compose pull postgres
   compose up -d --wait postgres
   ```

6. Restore. The empty cluster already has the `lutrel` role and database, so those two statements fail with
   "already exists"; anything else is a real error:

   ```bash
   gunzip -c ~/pg-upgrade/pg17-dumpall.sql.gz | compose exec -T postgres psql -U lutrel -d postgres > ~/pg-upgrade/restore.log 2>&1
   grep -i error ~/pg-upgrade/restore.log | grep -vi 'already exists'   # must print nothing
   ```

7. Compare the row counts: `counts | diff ~/counts-pg17.txt - && echo same`.
8. Run the migrations: `compose run --rm migrate`. The dump carries `lutrel_app` with its old password hash; this
   step sets it again from `POSTGRES_APP_PASSWORD` (`APP_DB_PASSWORD`, `grantAppRole` in `packages/db/migrate.ts`)
   and re-grants its privileges. Then start everything: `compose up -d --remove-orphans --wait`.
9. Check: `/health` is green (the server connects as `lutrel_app`, so that proves the login), sign in, sync a vault.
10. Keep `postgres_data` and the dump until step 9 has held for a few days, then remove the volume
    (`docker volume rm <project>_postgres_data`) and the dump.

Rollback before step 10: `compose down`, restore the previous compose file (Postgres 17 image
`postgres:17-alpine@sha256:a77aa70e641402a21411b92b721c58d10f23b50ae5fdd2333efd22d166e1e5f7`, volume
`postgres_data:/var/lib/postgresql/data`, volume entry `postgres_data`), `compose up -d --wait`. Data written after the
upgrade is lost, so this only covers a failed check shortly after.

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
| `OPAQUE_OPRF_SEED`, `OPAQUE_AKE_PRIVATE_KEY` | OPAQUE server secrets (`opaque-cf-bootstrap.ts`). Must stay stable. Back them up apart from the database (see [Backups](#backups)). |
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
- **postgres** stores accounts, key sets, vaults and every record version (`postgres_data_19` volume).
- **redis** stores login state and sessions (`redis_data` volume).
- Every container runs read-only, with `no-new-privileges` and all capabilities dropped except what the databases need.
