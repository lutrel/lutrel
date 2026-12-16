# Debugging the local databases (web)

The web app keeps the profile list and every profile's vault in SQLite databases in the browser's OPFS. Firefox has no
OPFS viewer, and the database worker holds an exclusive handle on each open database, so you cannot look at them from
outside. The dev build installs `window.lutrelDebug` for this.

- Dev builds only (`pnpm --filter web dev`). The production build fails if the name `lutrelDebug` ends up in a chunk
  (`apps/web/vite-plugin-forbid-in-bundle.ts`).
- Web only. The desktop shell uses native SQLite files. On mobile, pull the expo-sqlite files from the simulator or
  with `adb`.
- The databases hold ciphertext and metadata (`records.encryptedData`, key wraps, vault meta). The hook never touches
  `secretsStore`, so no key material or decrypted data goes through it.

## Use it

Open the devtools console of the dev build. Every call returns a promise.

```js
await lutrelDebug.list()
// { profiles, files, unlisted }: the registry rows, the OPFS file names, and databases no profile row names

console.table(await lutrelDebug.query("lutrel-profiles", "select * from profiles"))

await lutrelDebug.tables("lutrel-<profileId>")    // tables and views of a database
await lutrelDebug.pending("<profileId>")          // { queued, parked }: outbox changes not yet pushed
await lutrelDebug.download("lutrel-<profileId>")  // saves lutrel-<profileId>.sqlite3
```

| Call | Returns |
| --- | --- |
| `list()` | The profiles from the registry, the OPFS files, and `unlisted`: databases without a profile row |
| `query(db, sql, params?, { write? })` | Rows, for `console.table`. `params` fill the `?` placeholders |
| `tables(db)` | `name` and `type` from `sqlite_master` |
| `pending(profileId)` | The profile's outbox split into `queued` and `parked` rows |
| `download(db)` | Saves `<db>.sqlite3` to open in DB Browser for SQLite, TablePlus or the `sqlite3` CLI |

Database names: `lutrel-profiles` is the registry. A profile's database is the `databaseName` of its registry row;
`list()` shows it.

## Read-only by default

`query` accepts one `SELECT` or a reading `PRAGMA` (`user_version`, `table_info(...)`, `journal_mode` and similar).
Everything else throws, including several statements in one string and state-changing pragmas such as
`wal_checkpoint` or `optimize`. A write bypasses the outbox, migrations and `Vault.transaction`, so only pass
`{ write: true }` when you know what you are doing:

```js
await lutrelDebug.query("lutrel-<profileId>", "delete from outbox where seq = ?", [12], { write: true })
```

## How it works

`debugDatabase` in `packages/store/src/drivers/web.ts` runs your call on the client the app already has open, so there
is no lock conflict. Without an open client it opens a short-lived one and closes it afterwards. A database that does
not exist gives an error, and no file is created. In-memory databases (Firefox private window) take the same path. The
hook is in `apps/web/src/app/debug-hook.ts`.

A short-lived client can clash with the app opening the same database at the same moment. That is a dev-only edge case
of one call.
