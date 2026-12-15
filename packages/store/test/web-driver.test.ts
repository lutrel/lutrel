import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";

// SQLocal's Drizzle client: like the real one, `driver` answers a `get` that matched nothing
// with an empty array, not `undefined`.
vi.mock("sqlocal/drizzle", () => ({
  SQLocalDrizzle: class {
    driver = async (sql: string, _params: unknown[], method: string) => ({
      rows: sql.includes("'x'") ? [] : method === "get" ? ["b"] : [["b"]],
    });
    transaction = async (fn: (tx: unknown) => Promise<unknown>) =>
      await fn({ query: async (statement: { all: () => unknown }) => statement.all() });
    destroy = vi.fn(async () => undefined);
    deleteDatabaseFile = vi.fn(async () => undefined);
    sql = vi.fn(async (query: string) => [{ query }]);
    constructor(readonly config: { databasePath: string }) {
      clients.push(this as unknown as FakeClient);
    }
  },
}));

type FakeClient = {
  config: { databasePath: string };
  destroy: Mock;
  deleteDatabaseFile: Mock;
  sql: Mock;
};
const clients: FakeClient[] = [];

const getDirectory = vi.fn(async (): Promise<unknown> => ({}));
vi.stubGlobal("navigator", { storage: { getDirectory } });

/** The module checks OPFS once: a fresh import per test. */
async function load() {
  vi.resetModules();
  return await import("../src/drivers/web");
}

beforeEach(() => {
  clients.length = 0;
  getDirectory.mockReset().mockResolvedValue({});
});

describe("web driver", () => {
  it("answers a get that matched nothing with undefined, in and out of a transaction", async () => {
    const { createWebDriver } = await load();
    const driver = createWebDriver("test");

    expect((await driver.query("SELECT v FROM t WHERE v = 'x'", [], "get")).rows).toBeUndefined();
    expect((await driver.query("SELECT v FROM t", [], "get")).rows).toEqual(["b"]);
    expect((await driver.query("SELECT v FROM t WHERE v = 'x'", [], "all")).rows).toEqual([]);
    await driver.transaction(async (tx) => {
      expect((await tx.query("SELECT v FROM t WHERE v = 'x'", [], "get")).rows).toBeUndefined();
    });
  });

  it("opens <name>.sqlite3 and deletes the file, closing the client", async () => {
    const { createWebDriver, isWebStoragePersistent } = await load();
    const driver = createWebDriver("lutrel-test");
    await driver.query("SELECT v FROM t", [], "all");

    expect(await isWebStoragePersistent()).toBe(true);
    expect(clients.map((c) => c.config.databasePath)).toEqual(["lutrel-test.sqlite3"]);
    await driver.deleteDatabase();
    expect(clients[0]?.deleteDatabaseFile).toHaveBeenCalledWith(undefined, true);
  });

  describe("debugDatabase", () => {
    const fileHandles = new Set<string>();
    beforeEach(() => {
      fileHandles.clear();
      getDirectory.mockResolvedValue({
        getFileHandle: async (name: string) => {
          if (!fileHandles.has(name)) throw new DOMException("missing", "NotFoundError");
          return {};
        },
      });
    });

    it("queries the client the app has open, without opening another", async () => {
      const { createWebDriver, debugDatabase } = await load();
      await createWebDriver("lutrel-a").query("SELECT v FROM t", [], "all");

      const rows = await debugDatabase("lutrel-a", (client) => client.sql("select 1"));

      expect(rows).toEqual([{ query: "select 1" }]);
      expect(clients).toHaveLength(1);
      expect(clients[0]?.sql).toHaveBeenCalledWith("select 1");
    });

    it("opens a database nobody has open in a short-lived client, closed after", async () => {
      const { debugDatabase } = await load();
      fileHandles.add("lutrel-b.sqlite3");

      await debugDatabase("lutrel-b", (client) => client.sql("select 1"));

      expect(clients.map((c) => c.config.databasePath)).toEqual(["lutrel-b.sqlite3"]);
      expect(clients[0]?.destroy).toHaveBeenCalled();
    });

    it("answers null for a database that doesn't exist, creating no file", async () => {
      const { debugDatabase } = await load();
      const fn = vi.fn();

      expect(await debugDatabase("lutrel-none", fn)).toBeNull();
      expect(fn).not.toHaveBeenCalled();
      expect(clients).toHaveLength(0);
    });

    it("forgets a client once the app closes or deletes it", async () => {
      const { createWebDriver, debugDatabase } = await load();
      const closed = createWebDriver("lutrel-a");
      await closed.query("SELECT v FROM t", [], "all");
      await closed.destroy();
      const deleted = createWebDriver("lutrel-b");
      await deleted.query("SELECT v FROM t", [], "all");
      await deleted.deleteDatabase();

      expect(await debugDatabase("lutrel-a", async () => "open")).toBeNull();
      expect(await debugDatabase("lutrel-b", async () => "open")).toBeNull();
    });
  });

  describe("without OPFS (Firefox private window)", () => {
    beforeEach(() => {
      getDirectory.mockRejectedValue(new DOMException("Security error", "SecurityError"));
    });

    it("keeps one in-memory database per name across close and reopen", async () => {
      const { createWebDriver, isWebStoragePersistent } = await load();
      const first = createWebDriver("lutrel-a");
      await first.query("SELECT v FROM t", [], "all");
      await first.destroy();
      await createWebDriver("lutrel-a").query("SELECT v FROM t", [], "all");
      await createWebDriver("lutrel-b").query("SELECT v FROM t", [], "all");

      expect(await isWebStoragePersistent()).toBe(false);
      expect(clients.map((c) => c.config.databasePath)).toEqual([":memory:", ":memory:"]);
      expect(clients[0]?.destroy).not.toHaveBeenCalled();
      expect(getDirectory).toHaveBeenCalledTimes(1);
    });

    it("drops a deleted database: the name opens empty again", async () => {
      const { createWebDriver } = await load();
      const driver = createWebDriver("lutrel-a");
      await driver.query("SELECT v FROM t", [], "all");

      await driver.deleteDatabase();
      await createWebDriver("lutrel-a").query("SELECT v FROM t", [], "all");

      expect(clients).toHaveLength(2);
      expect(clients[0]?.destroy).toHaveBeenCalled();
      expect(clients[0]?.deleteDatabaseFile).not.toHaveBeenCalled();
    });

    it("lets debugDatabase query an in-memory database, closed or not", async () => {
      const { createWebDriver, debugDatabase } = await load();
      const driver = createWebDriver("lutrel-a");
      await driver.query("SELECT v FROM t", [], "all");
      await driver.destroy();

      await debugDatabase("lutrel-a", (client) => client.sql("select 1"));

      expect(clients).toHaveLength(1);
      expect(clients[0]?.sql).toHaveBeenCalledWith("select 1");
      expect(await debugDatabase("lutrel-b", async () => "open")).toBeNull();
    });
  });
});
