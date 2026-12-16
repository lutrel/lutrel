import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { OpenDatabase, QueryMethod, QueryResult, SqlDriver } from "../src/driver";

/**
 * In-memory SqlDriver for tests, backed by Node's built-in SQLite. Mirrors the
 * app drivers' contract: array rows, one connection, no nested transactions.
 */
class NodeSqliteDriver implements SqlDriver {
  private readonly db: DatabaseSync;
  private readonly inTransaction: boolean;

  private readonly onDelete?: () => void;

  constructor(db: DatabaseSync, inTransaction = false, onDelete?: () => void) {
    this.db = db;
    this.inTransaction = inTransaction;
    this.onDelete = onDelete;
  }

  async query(sql: string, params: unknown[], method: QueryMethod): Promise<QueryResult> {
    const statement = this.db.prepare(sql);
    const bind = params as SQLInputValue[];
    if (method === "run") {
      statement.run(...bind);
      return { rows: [] };
    }
    statement.setReturnArrays(true);
    if (method === "get") return { rows: statement.get(...bind) as unknown as unknown[] };
    return { rows: statement.all(...bind) };
  }

  async transaction<T>(fn: (tx: SqlDriver) => Promise<T>): Promise<T> {
    if (this.inTransaction) throw new Error("nested transactions are not supported");
    this.db.exec("BEGIN");
    try {
      const result = await fn(new NodeSqliteDriver(this.db, true));
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  async destroy(): Promise<void> {
    if (!this.inTransaction && this.db.isOpen) this.db.close();
  }

  async deleteDatabase(): Promise<void> {
    if (this.inTransaction) throw new Error("can't delete the database inside a transaction");
    await this.destroy();
    this.onDelete?.();
  }
}

export function createTestDriver(): SqlDriver {
  return new NodeSqliteDriver(new DatabaseSync(":memory:"));
}

/**
 * Named in-memory databases, like files on a device: opening a name again sees
 * what was written before (until `deleteDatabase`). `names()` lists the
 * databases that exist.
 */
export function createTestDatabases(): { open: OpenDatabase; names: () => string[] } {
  const files = new Map<string, string>();
  const dir = mkdtempSync(join(tmpdir(), "lutrel-store-"));

  const open: OpenDatabase = (name) => {
    const path = join(dir, `${name}.sqlite3`);
    files.set(name, path);
    return new NodeSqliteDriver(new DatabaseSync(path), false, () => {
      rmSync(path, { force: true });
      files.delete(name);
    });
  };
  return { open, names: () => [...files.keys()].sort() };
}

const REGISTRY_NAME = "lutrel-profiles";
const PROFILE_NAME = /^lutrel-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function bindIpc(value: unknown): SQLInputValue {
  if (value === null || typeof value === "string") return value;
  if (typeof value === "boolean") return value ? 1n : 0n;
  if (typeof value === "number") return Number.isInteger(value) ? BigInt(value) : value;
  const entries = value && typeof value === "object" ? Object.entries(value) : [];
  if (entries.length === 1) {
    const [tag, inner] = entries[0]!;
    if (tag === "$blob" && typeof inner === "string") return Buffer.from(inner, "base64");
    if (tag === "$bigint" && typeof inner === "string") return BigInt(inner);
  }
  throw new Error("unsupported parameter");
}

function ipcColumn(value: unknown): unknown {
  if (value instanceof Uint8Array) return { $blob: Buffer.from(value).toString("base64") };
  if (typeof value === "bigint") {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(value)
      : { $bigint: value.toString() };
  }
  return value;
}

/**
 * The desktop app's database commands (apps/desktop/src-tauri/src/databases.rs) on node:sqlite files,
 * for `createIpcDriver`: same names, results and value encoding. Arguments and results go through
 * JSON as over IPC, and every call yields first, so concurrent calls interleave unless the driver
 * serializes them. `calls` lists the commands invoked.
 */
export function createFakeIpcTransport(): {
  invoke: <T>(command: string, args: Record<string, unknown>) => Promise<T>;
  calls: string[];
} {
  const dir = mkdtempSync(join(tmpdir(), "lutrel-ipc-"));
  const open = new Map<string, DatabaseSync>();
  const calls: string[] = [];
  const path = (name: string) => join(dir, `${name}.db`);

  const commands: Record<string, (args: Record<string, unknown>) => unknown> = {
    db_query: ({ name, sql, params, method }) => {
      const n = name as string;
      let db = open.get(n);
      if (!db) {
        db = new DatabaseSync(path(n));
        open.set(n, db);
      }
      const statement = db.prepare(sql as string);
      statement.setReadBigInts(true);
      const bind = (params as unknown[]).map(bindIpc);
      if (method === "run") {
        statement.run(...bind);
        return { rows: [] };
      }
      statement.setReturnArrays(true);
      const rows = (statement.all(...bind) as unknown as unknown[][]).map((row) =>
        row.map(ipcColumn),
      );
      return { rows: method === "get" ? (rows[0] ?? null) : rows };
    },
    db_exists: ({ name }) => open.has(name as string) || existsSync(path(name as string)),
    db_close: ({ name }) => {
      open.get(name as string)?.close();
      open.delete(name as string);
      return null;
    },
    db_delete: ({ name }) => {
      open.get(name as string)?.close();
      open.delete(name as string);
      rmSync(path(name as string), { force: true });
      return null;
    },
  };

  const invoke = async <T>(command: string, args: Record<string, unknown>): Promise<T> => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    calls.push(command);
    const run = commands[command];
    if (!run) throw `unknown command ${command}`;
    const parsed = JSON.parse(JSON.stringify(args)) as Record<string, unknown>;
    const name = parsed.name as string;
    if (name !== REGISTRY_NAME && !PROFILE_NAME.test(name)) throw "invalid database name";
    try {
      return JSON.parse(JSON.stringify(run(parsed) ?? null)) as T;
    } catch (e) {
      // Tauri rejects with the command's error string, not an Error.
      throw e instanceof Error ? e.message : e;
    }
  };
  return { invoke, calls };
}
