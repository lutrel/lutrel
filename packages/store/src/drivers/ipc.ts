import { fromBase64, toBase64 } from "@repo/util";
import type { QueryMethod, QueryResult, SqlDriver } from "../driver";
import { createLock, type Lock } from "../lock";

/**
 * Calls a command of the desktop app (`@tauri-apps/api` `invoke`), so the store needs no Tauri
 * dependency. Rejects with the command's error.
 */
export type Invoke = <T>(command: string, args: Record<string, unknown>) => Promise<T>;

/** How a blob and an integer past the JS safe range cross IPC (apps/desktop/CLAUDE.md, Databases). */
export const BLOB_TAG = "$blob";
export const BIGINT_TAG = "$bigint";

export function encodeIpcValue(value: unknown): unknown {
  if (value instanceof Uint8Array) return { [BLOB_TAG]: toBase64(value) };
  if (value instanceof ArrayBuffer) return { [BLOB_TAG]: toBase64(new Uint8Array(value)) };
  if (typeof value === "bigint") return { [BIGINT_TAG]: value.toString() };
  return value ?? null;
}

export function decodeIpcValue(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const tagged = value as Record<string, unknown>;
  if (typeof tagged[BLOB_TAG] === "string") return fromBase64(tagged[BLOB_TAG]);
  if (typeof tagged[BIGINT_TAG] === "string") return BigInt(tagged[BIGINT_TAG]);
  return value;
}

const decodeRow = (row: unknown) => (Array.isArray(row) ? row.map(decodeIpcValue) : row);

/** Locks by database name: the app keeps one connection per name, shared by every driver on it. */
const locksByTransport = new WeakMap<Invoke, Map<string, Lock>>();

function lockFor(invoke: Invoke, name: string): Lock {
  let locks = locksByTransport.get(invoke);
  if (!locks) {
    locks = new Map();
    locksByTransport.set(invoke, locks);
  }
  let lock = locks.get(name);
  if (!lock) {
    lock = createLock();
    locks.set(name, lock);
  }
  return lock;
}

/** Tauri rejects with the command's error string; callers expect an `Error`. */
async function call<T>(invoke: Invoke, command: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (e) {
    throw e instanceof Error ? e : new Error(String(e));
  }
}

/**
 * The desktop app's native SQLite over IPC. A transaction is `BEGIN` / `COMMIT` on the app's one
 * connection, so every query and transaction is serialized through the database's lock, as in
 * `./native.ts`: a query issued meanwhile would otherwise run inside the transaction.
 */
class IpcDriver implements SqlDriver {
  private readonly name: string;
  private readonly invoke: Invoke;
  private readonly lock: Lock;
  /** Set on drivers handed out by `transaction`; they already hold the lock. */
  private readonly bound: boolean;

  constructor(name: string, invoke: Invoke, bound = false) {
    this.name = name;
    this.invoke = invoke;
    this.lock = lockFor(invoke, name);
    this.bound = bound;
  }

  private async execute(sql: string, params: unknown[], method: QueryMethod): Promise<QueryResult> {
    const { rows } = await call<{ rows: unknown }>(this.invoke, "db_query", {
      name: this.name,
      sql,
      params: params.map(encodeIpcValue),
      method,
    });
    if (method === "get") {
      return { rows: (rows === null ? undefined : decodeRow(rows)) as unknown[] };
    }
    return { rows: (rows as unknown[]).map(decodeRow) };
  }

  async query(sql: string, params: unknown[], method: QueryMethod): Promise<QueryResult> {
    if (this.bound) return await this.execute(sql, params, method);
    return await this.lock(() => this.execute(sql, params, method));
  }

  async transaction<T>(fn: (tx: SqlDriver) => Promise<T>): Promise<T> {
    if (this.bound) throw new Error("nested transactions are not supported");
    return await this.lock(async () => {
      await this.execute("BEGIN", [], "run");
      let result: T;
      try {
        result = await fn(new IpcDriver(this.name, this.invoke, true));
      } catch (e) {
        await this.execute("ROLLBACK", [], "run").catch(() => undefined);
        throw e;
      }
      await this.execute("COMMIT", [], "run");
      return result;
    });
  }

  async exists(): Promise<boolean> {
    const check = () => call<boolean>(this.invoke, "db_exists", { name: this.name });
    if (this.bound) return await check();
    return await this.lock(check);
  }

  async destroy(): Promise<void> {
    if (this.bound) return;
    await this.lock(() => call<void>(this.invoke, "db_close", { name: this.name }));
  }

  async deleteDatabase(): Promise<void> {
    if (this.bound) throw new Error("can't delete the database inside a transaction");
    await this.lock(() => call<void>(this.invoke, "db_delete", { name: this.name }));
  }
}

/** `name` without extension: the app stores `<name>.db` in its data directory. */
export function createIpcDriver(name: string, invoke: Invoke): SqlDriver {
  return new IpcDriver(name, invoke);
}
