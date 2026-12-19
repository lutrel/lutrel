# @repo/db

Drizzle ORM schema + migrations for [Lutrel](../../README.md). PostgreSQL 19.

## Consumers

- `apps/server`

## What's in here

- Drizzle schema definitions (`src/schema/*`)
- Relations declared with the new `defineRelationsPart` API (this repo runs **Drizzle 1.0 beta**, which differs from current stable docs — see [drizzle-team/drizzle-orm](https://github.com/drizzle-team/drizzle-orm) beta notes)
- Generated migration SQL in `drizzle/`
- `devResetDB.ts` — wipes + re-applies the dev database

## Encrypted-at-rest columns

The server never sees plaintext for:

- **email** — XChaCha20-Poly1305 ciphertext + server-keyed HMAC-SHA256 lookup hash
- **account key** — wrapped by `serverKEK` (from OPAQUE's `export_key`, ADR 0007) and (separately) by `recoveryKEK`

## Env

`DATABASE_URL` comes from `apps/server/.env` (`index.ts`, `drizzle.config.ts`, `devSeed.ts`); this package has no `.env`
of its own.

## Commands

From repo root:

```bash
pnpm db:up         # Start Postgres + Redis via Docker
pnpm db:generate   # Generate migration SQL from schema diffs
pnpm db:migrate    # Apply migrations
```

From this directory:

```bash
bun ./devResetDB.ts   # Nuke + rebuild dev DB
```
