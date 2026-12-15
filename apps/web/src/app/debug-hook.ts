import { type ProfileEntry, type ProfileStore, REGISTRY_DATABASE } from "@repo/store";
import { debugDatabase, isWebStoragePersistent } from "@repo/store/drivers/web";
import { DEBUG_GLOBAL } from "./debug-global";

type Row = Record<string, unknown>;

/**
 * Dev builds only (packages/store/CLAUDE.md, Debugging): looks into the profile registry and the profile
 * databases. They hold ciphertext and metadata; nothing here touches `secretsStore`.
 */
export type LutrelDebug = {
  /** The registry's profiles and the OPFS files; `unlisted` are databases no profile row names. */
  list(): Promise<{ profiles: ProfileEntry[]; files: string[]; unlisted: string[] }>;
  /** Rows for `console.table`. Only `SELECT` / reading `PRAGMA` unless `{ write: true }`. */
  query(
    dbName: string,
    sql: string,
    params?: unknown[],
    options?: { write?: boolean },
  ): Promise<Row[]>;
  tables(dbName: string): Promise<Row[]>;
  /** The profile's outbox: changes still to push, and the parked ones. */
  pending(profileId: string): Promise<{ queued: Row[]; parked: Row[] }>;
  /** Saves `<dbName>.sqlite3`, for DB Browser for SQLite, TablePlus or the `sqlite3` CLI. */
  download(dbName: string): Promise<void>;
};

/** Bare `PRAGMA name` forms that only read; others act (`wal_checkpoint`, `optimize`). */
const READING_PRAGMAS = new Set([
  "user_version",
  "schema_version",
  "application_id",
  "page_count",
  "page_size",
  "freelist_count",
  "foreign_keys",
  "journal_mode",
  "encoding",
  "table_list",
  "database_list",
  "compile_options",
  "integrity_check",
  "quick_check",
  "foreign_key_check",
]);

/** `PRAGMA name(arg)` forms that only read; the others (`user_version(3)`) set a value. */
const READING_PRAGMAS_WITH_ARGUMENT = new Set([
  "table_info",
  "table_xinfo",
  "table_list",
  "index_list",
  "index_info",
  "index_xinfo",
  "foreign_key_list",
]);

/**
 * A write would bypass the outbox, migrations and `Vault.transaction`. One statement only, so
 * `select 1; delete …` is refused too.
 */
export function isReadOnlySql(sql: string): boolean {
  const statement = sql.trim().replace(/;\s*$/, "");
  if (statement.includes(";")) return false;
  if (/^select\b/i.test(statement)) return true;
  const pragma = /^pragma\s+(?:\w+\.)?(\w+)\s*(\(|=)?/i.exec(statement);
  if (!pragma) return false;
  const name = pragma[1]!.toLowerCase();
  if (!pragma[2]) return READING_PRAGMAS.has(name);
  return pragma[2] === "(" && READING_PRAGMAS_WITH_ARGUMENT.has(name);
}

async function opfsFiles(): Promise<string[]> {
  if (!(await isWebStoragePersistent())) return [];
  const names: string[] = [];
  for await (const name of (await navigator.storage.getDirectory()).keys()) names.push(name);
  return names.sort();
}

function onDatabase<T>(dbName: string, fn: Parameters<typeof debugDatabase<T>>[1]): Promise<T> {
  return debugDatabase(dbName, fn).then((result) => {
    if (result === null) throw new Error(`No database "${dbName}" on this device`);
    return result;
  });
}

const REVOKE_DELAY_MS = 1000;

function saveFile(file: Blob, fileName: string): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  // Firefox starts the download after click() returns; revoking at once can cancel it.
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
}

export function createDebugHook(profiles: ProfileStore): LutrelDebug {
  const query: LutrelDebug["query"] = async (dbName, sql, params = [], options = {}) => {
    if (!options.write && !isReadOnlySql(sql)) {
      throw new Error("Read-only: pass { write: true } to run anything but SELECT / PRAGMA");
    }
    return await onDatabase(dbName, (client) => client.sql<Row>(sql, ...params));
  };

  return {
    async list() {
      const [entries, files] = await Promise.all([profiles.list(), opfsFiles()]);
      const listed = new Set([REGISTRY_DATABASE, ...entries.map((entry) => entry.databaseName)]);
      const unlisted = files
        .filter((name) => name.endsWith(".sqlite3"))
        .map((name) => name.slice(0, -".sqlite3".length))
        .filter((name) => !listed.has(name));
      return { profiles: entries, files, unlisted };
    },
    query,
    tables: (dbName) =>
      query(
        dbName,
        "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name",
      ),
    async pending(profileId) {
      const entry = await profiles.get(profileId);
      if (!entry) throw new Error(`No profile "${profileId}" on this device`);
      const rows = await query(entry.databaseName, "SELECT * FROM outbox ORDER BY seq");
      return {
        queued: rows.filter((row) => row.parkedAt == null),
        parked: rows.filter((row) => row.parkedAt != null),
      };
    },
    async download(dbName) {
      const file = await onDatabase(dbName, (client) => client.getDatabaseFile());
      saveFile(file, `${dbName}.sqlite3`);
    },
  };
}

export function installDebugHook(profiles: ProfileStore): void {
  window[DEBUG_GLOBAL] = createDebugHook(profiles);
}
