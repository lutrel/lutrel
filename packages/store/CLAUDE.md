# packages/store — local (on-device) DB

```bash
pnpm --filter @repo/store migrations:generate   # after editing src/schema/tables.ts
pnpm --filter @repo/store test:browser          # web driver on real SQLocal (Vitest browser mode, Chromium)
```

One SQLite database **per profile** (`Vault`) plus a device-level profile registry (`ProfileStore`,
`src/profiles.ts`; ADR 0001 D2, amended 2026-10-07). Drizzle (sqlite) schema in `src/schema/tables.ts`
(profile DB) and `src/schema/registry-tables.ts` (registry, no key material). `ProfileStore` keeps an opened `Vault` until
`close` / `remove`, so a profile is never open twice; `remove` deletes the profile's database file. drizzle-kit writes `drizzle/` and
`drizzle-registry/`, bundled into `src/migrations.generated.ts` / `src/registry-migrations.generated.ts`
(never edit either by hand; a test fails if they drift). A migration's version is its position in the
sorted folder list, so `test/migrations.test.ts` pins the applied names: append the new one there, and regenerate
(newer timestamp) a migration from an older branch that would sort before it. Our own runner (`src/migrations.ts`,
`PRAGMA user_version`) applies them. Queries go through
`drizzle-orm/sqlite-proxy` over `SqlDriver` (array rows). **Never use Drizzle's `db.transaction()`**:
it can't isolate a proxied connection. Use `SqlDriver.transaction` (`Vault.transaction`).
Filter pending versions with `isPending` (`tables.ts`), not `eq(records.syncState, "pending")`: SQLite only uses the
partial index `records_pending_idx` when the query repeats its literal condition (`test/query-plans.test.ts`).
Drivers: `src/drivers/web.ts` (sqlocal, OPFS), `native.ts` (expo-sqlite), `ipc.ts` (the desktop app's native
SQLite over an `invoke` function, no Tauri dependency; its blob / bigint encoding is apps/desktop/CLAUDE.md, Databases).
The native and IPC drivers serialize every query and transaction per database through a `createLock` lock: their
transactions are statements on one connection. `test/node-sqlite-driver.ts` has `createFakeIpcTransport`, the
desktop app's commands on node:sqlite, for `test/ipc-driver.test.ts`.
The web driver leans on SQLocal internals (`src/drivers/web.ts`); `test/browser/` covers its transactions, so run
it when bumping `sqlocal`.

**Debugging (web, dev builds only).** Firefox has no OPFS viewer, and SQLocal's worker holds an exclusive handle on
each open database, so the dev build installs `window.lutrelDebug` (`apps/web/src/app/debug-hook.ts`, behind
`import.meta.env.DEV`; the production build fails if the name shows up, `vite-plugin-forbid-in-bundle.ts`):
`list()` (registry rows, OPFS files, `unlisted` files no profile names), `query(db, sql, params?)` (rows for
`console.table`), `tables(db)`, `pending(profileId)` (queued and parked outbox changes) and `download(db)`
(`<db>.sqlite3` for DB Browser for SQLite, TablePlus or `sqlite3`). Databases are `lutrel-profiles` and each
profile's `databaseName`. It goes through `debugDatabase` (`src/drivers/web.ts`): the client the app has open, else
a short-lived one; in-memory databases too. `query` takes only `SELECT` / reading `PRAGMA` unless `{ write: true }`:
a write bypasses the outbox, migrations and `Vault.transaction`. It never touches `secretsStore`: the databases
hold ciphertext and metadata only. Not in the desktop shell (native SQLite files) or on mobile: pull the expo-sqlite
files from the simulator or with `adb`. Usage: `docs/debugging-local-databases.md`.

A profile's secret key (ADR 0008 D4) goes through `ProfileStore.loadSecretKey` / `saveSecretKey`: `key_material`
(`secretKey`) unless the platform hands `ProfileStore` its own `SecretKeyStorage` (`secretKeys`; mobile: `src/secret-keys.native.ts`); `remove` clears both.
A local profile's pending link (`pendingLink`, sealed, ADR 0008 D4 Linking) is dropped by `setLocalKeyMaterial` and by
the `recoveryWrap` of `setAccountKeyMaterial`, which also takes the proven key (`secretKey`) in its transaction. The
`vaultKit` (sealed, written by `createLocalVault`) goes the same two ways.

What a device copy exposes: `docs/security/threat-model-inputs.md` — keep it current when on-device storage or key
caching changes.
