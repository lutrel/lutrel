import { beforeEach, describe, expect, it } from "vitest";
import type { SqlDriver } from "../src/driver";
import { createIpcDriver } from "../src/drivers/ipc";
import { ProfileStore } from "../src/profiles";
import { createFakeIpcTransport } from "./node-sqlite-driver";

const NAME = "lutrel-0b6b7c1e-3f1a-4c2d-9e8f-123456789abc";

let transport: ReturnType<typeof createFakeIpcTransport>;
let driver: SqlDriver;

beforeEach(async () => {
  transport = createFakeIpcTransport();
  driver = createIpcDriver(NAME, transport.invoke);
  await driver.query("CREATE TABLE t (v TEXT)", [], "run");
});

const values = async (d = driver) =>
  (await d.query("SELECT v FROM t ORDER BY v", [], "values")).rows as [string][];

describe("IPC driver", () => {
  it("returns positional rows for all/values and a single row for get", async () => {
    await driver.query("INSERT INTO t VALUES (?), (?)", ["a", "b"], "run");

    expect((await driver.query("SELECT v, 1 FROM t ORDER BY v", [], "all")).rows).toEqual([
      ["a", 1],
      ["b", 1],
    ]);
    expect((await driver.query("SELECT v FROM t WHERE v = ?", ["b"], "get")).rows).toEqual(["b"]);
    expect((await driver.query("SELECT v FROM t WHERE v = 'x'", [], "get")).rows).toBeUndefined();
    expect((await driver.query("INSERT INTO t VALUES ('c')", [], "run")).rows).toEqual([]);
  });

  it("round-trips blobs, big integers, reals, booleans and null", async () => {
    await driver.query("CREATE TABLE v (b BLOB, i INTEGER, r REAL, f INTEGER, n TEXT)", [], "run");
    const blob = new Uint8Array([0, 1, 2, 250, 255]);
    const big = 2n ** 60n + 1n;
    await driver.query("INSERT INTO v VALUES (?, ?, ?, ?, ?)", [blob, big, 1.5, true, null], "run");

    const row = (await driver.query("SELECT b, i, r, f, n, typeof(b) FROM v", [], "get"))
      .rows as unknown[];
    expect(row).toEqual([blob, big, 1.5, 1, null, "blob"]);
    expect(row[0]).toBeInstanceOf(Uint8Array);
  });

  it("keeps an outside write out of a transaction that rolls back", async () => {
    const tx = driver.transaction(async (t) => {
      await t.query("INSERT INTO t VALUES ('inside')", [], "run");
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error("rollback");
    });
    // Issued while the transaction is open: must neither join it nor be rolled back with it.
    const outside = driver.query("INSERT INTO t VALUES ('outside')", [], "run");

    await expect(tx).rejects.toThrow("rollback");
    await outside;

    expect(await values()).toEqual([["outside"]]);
  });

  it("isolates a transaction from another driver on the same database", async () => {
    const other = createIpcDriver(NAME, transport.invoke);
    const tx = driver.transaction(async (t) => {
      await t.query("INSERT INTO t VALUES ('inside')", [], "run");
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error("rollback");
    });
    const outside = other.query("INSERT INTO t VALUES ('outside')", [], "run");

    await expect(tx).rejects.toThrow("rollback");
    await outside;
    expect(await values(other)).toEqual([["outside"]]);
  });

  it("commits a transaction and resolves its result", async () => {
    const result = await driver.transaction(async (t) => {
      await t.query("INSERT INTO t VALUES ('a')", [], "run");
      return (await t.query("SELECT count(*) FROM t", [], "get")).rows;
    });

    expect(result).toEqual([1]);
    expect(await values()).toEqual([["a"]]);
  });

  it("runs concurrent transactions one after another instead of failing", async () => {
    await Promise.all(
      ["a", "b", "c"].map((v) =>
        driver.transaction(async (t) => {
          await t.query("INSERT INTO t VALUES (?)", [v], "run");
          await t.query("INSERT INTO t VALUES (?)", [`${v}2`], "run");
        }),
      ),
    );

    expect(await values()).toEqual([["a"], ["a2"], ["b"], ["b2"], ["c"], ["c2"]]);
  });

  it("refuses nested transactions", async () => {
    await expect(driver.transaction((tx) => tx.transaction(async () => 1))).rejects.toThrow(
      "nested",
    );
    expect(await values()).toEqual([]);
  });

  it("rejects a failed command with an Error and keeps working", async () => {
    const failed = driver.query("INSERT INTO missing VALUES (1)", [], "run");
    await expect(failed).rejects.toBeInstanceOf(Error);
    await expect(failed).rejects.toThrow("no such table");

    await driver.query("INSERT INTO t VALUES ('after')", [], "run");
    expect(await values()).toEqual([["after"]]);
  });

  it("tells whether the database exists without creating it", async () => {
    const other = createIpcDriver("lutrel-11111111-2222-4333-8444-555555555555", transport.invoke);

    expect(await other.exists?.()).toBe(false);
    expect(await other.exists?.()).toBe(false);
    expect(await driver.exists?.()).toBe(true);
  });

  it("answers exists inside a transaction without waiting on its own lock", async () => {
    const inside = await driver.transaction(async (tx) => await tx.exists?.());
    expect(inside).toBe(true);
  });

  it("keeps the data across close and reopen", async () => {
    await driver.query("INSERT INTO t VALUES ('kept')", [], "run");
    await driver.destroy();

    const reopened = createIpcDriver(NAME, transport.invoke);
    expect(await reopened.exists?.()).toBe(true);
    expect(await values(reopened)).toEqual([["kept"]]);
  });

  it("deletes the database: it no longer exists and opens empty", async () => {
    await driver.query("INSERT INTO t VALUES ('gone')", [], "run");
    await driver.deleteDatabase();

    const again = createIpcDriver(NAME, transport.invoke);
    expect(await again.exists?.()).toBe(false);
    expect((await again.query("SELECT name FROM sqlite_master", [], "all")).rows).toEqual([]);
  });

  it("refuses to delete the database from inside a transaction", async () => {
    await expect(driver.transaction((tx) => tx.deleteDatabase())).rejects.toThrow();
    expect(transport.calls).not.toContain("db_delete");
  });

  it("carries a profile and its registry entry over a restart", async () => {
    const profileId = "0b6b7c1e-3f1a-4c2d-9e8f-000000000001";
    const open = (name: string) => createIpcDriver(name, transport.invoke);
    const store = new ProfileStore(open);
    await store.create(
      { profileId, mode: "local", email: null, userId: null },
      async (vault) => {
        await vault.getProfile();
      },
      { name: "Home" },
    );
    await store.close(profileId);

    const restarted = new ProfileStore(open);
    expect((await restarted.list()).map((p) => [p.profileId, p.name])).toEqual([
      [profileId, "Home"],
    ]);
  });
});
