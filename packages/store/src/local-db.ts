import { booleanFromInteger, refineSqliteCodecs } from "drizzle-orm/sqlite-core";
import { drizzle, type SqliteRemoteDatabase } from "drizzle-orm/sqlite-proxy";
import type { SqlDriver } from "./driver";

/** Typed Drizzle handle over a SqlDriver (or a transaction-bound one). */
export type LocalDb = SqliteRemoteDatabase;

function arrayRowsOnly(rowMode: "array" | "object" | undefined): void {
  // Drivers return positional rows only (see QueryResult); a raw db.all / db.get asks for objects.
  if (rowMode === "object")
    throw new Error("object rows are not supported: use a query builder or db.values()");
}

// sqlite-proxy maps no column values by itself; these are the modes the schemas use.
const codecs = refineSqliteCodecs({
  "integer:boolean": { normalize: booleanFromInteger },
  "text:json": { normalize: JSON.parse },
});

export function createLocalDb(driver: SqlDriver): LocalDb {
  return drizzle(
    {
      all: async (sql: string, params: unknown[], rowMode?: "array" | "object") => {
        arrayRowsOnly(rowMode);
        return (await driver.query(sql, params, "all")).rows as never;
      },
      get: async (sql: string, params: unknown[], rowMode?: "array" | "object") => {
        arrayRowsOnly(rowMode);
        return (await driver.query(sql, params, "get")).rows as never;
      },
      run: async (sql: string, params: unknown[]) => await driver.query(sql, params, "run"),
    },
    { codecs },
  );
}
