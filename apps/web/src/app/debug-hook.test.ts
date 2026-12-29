import type { ProfileEntry, ProfileStore } from "@repo/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDebugHook, installDebugHook, isReadOnlySql } from "./debug-hook";

const client = vi.hoisted(() => ({ sql: vi.fn(), getDatabaseFile: vi.fn() }));
const debugDatabase = vi.hoisted(() => vi.fn());
const isWebStoragePersistent = vi.hoisted(() => vi.fn());
vi.mock("@repo/store/drivers/web", () => ({ debugDatabase, isWebStoragePersistent }));

const entry = {
  profileId: "p1",
  mode: "local",
  databaseName: "lutrel-p1",
} as ProfileEntry;
const profiles = {
  list: async () => [entry],
  get: async (id: string) => (id === entry.profileId ? entry : null),
} as unknown as ProfileStore;

const databases = new Set(["lutrel-profiles", "lutrel-p1"]);

beforeEach(() => {
  isWebStoragePersistent.mockResolvedValue(true);
  debugDatabase.mockImplementation(async (name: string, fn: (c: typeof client) => unknown) =>
    databases.has(name) ? await fn(client) : null,
  );
  const files = ["lutrel-profiles.sqlite3", "lutrel-p1.sqlite3", "lutrel-gone.sqlite3", ".tmp"];
  vi.stubGlobal("navigator", {
    storage: {
      getDirectory: async () => ({
        keys: async function* () {
          yield* files;
        },
      }),
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("isReadOnlySql", () => {
  it.each([
    "select * from profiles",
    "  SELECT 1;",
    "pragma user_version",
    "PRAGMA table_info(records)",
    "pragma main.index_list('records')",
    "pragma table_list",
    "pragma journal_mode",
  ])("lets %s through", (sql) => {
    expect(isReadOnlySql(sql)).toBe(true);
  });

  it.each([
    "delete from outbox",
    "with x as (select 1) delete from outbox",
    "select 1; delete from outbox",
    "pragma user_version = 3",
    "pragma user_version(3)",
    "pragma wal_checkpoint",
    "pragma wal_checkpoint(truncate)",
    "pragma optimize",
    "pragma journal_mode = delete",
    "",
  ])("refuses %s", (sql) => {
    expect(isReadOnlySql(sql)).toBe(false);
  });
});

describe("debug hook", () => {
  it("lists the profiles and the OPFS files, flagging databases no profile names", async () => {
    const result = await createDebugHook(profiles).list();

    expect(result.profiles).toEqual([entry]);
    expect(result.files).toEqual([
      ".tmp",
      "lutrel-gone.sqlite3",
      "lutrel-p1.sqlite3",
      "lutrel-profiles.sqlite3",
    ]);
    expect(result.unlisted).toEqual(["lutrel-gone"]);
  });

  it("lists no files without OPFS", async () => {
    isWebStoragePersistent.mockResolvedValue(false);

    expect((await createDebugHook(profiles).list()).files).toEqual([]);
  });

  it("runs a read through the database's client, with params", async () => {
    client.sql.mockResolvedValue([{ profileId: "p1" }]);

    const rows = await createDebugHook(profiles).query(
      "lutrel-profiles",
      "select * from profiles where mode = ?",
      ["local"],
    );

    expect(rows).toEqual([{ profileId: "p1" }]);
    expect(debugDatabase).toHaveBeenCalledWith("lutrel-profiles", expect.any(Function));
    expect(client.sql).toHaveBeenCalledWith("select * from profiles where mode = ?", "local");
  });

  it("refuses a write unless asked for one", async () => {
    const hook = createDebugHook(profiles);

    await expect(hook.query("lutrel-p1", "delete from outbox")).rejects.toThrow(/Read-only/);
    expect(client.sql).not.toHaveBeenCalled();
    await hook.query("lutrel-p1", "delete from outbox", [], { write: true });
    expect(client.sql).toHaveBeenCalledWith("delete from outbox");
  });

  it("throws for a database that isn't on the device", async () => {
    await expect(createDebugHook(profiles).query("lutrel-none", "select 1")).rejects.toThrow(
      'No database "lutrel-none" on this device',
    );
  });

  it("lists the tables", async () => {
    client.sql.mockResolvedValue([{ name: "records", type: "table" }]);

    expect(await createDebugHook(profiles).tables("lutrel-p1")).toEqual([
      { name: "records", type: "table" },
    ]);
    expect(client.sql.mock.calls[0]?.[0]).toMatch(/FROM sqlite_master/);
  });

  it("splits a profile's outbox into queued and parked changes", async () => {
    const queued = { seq: 1, changeId: "a", parkedAt: null };
    const parked = { seq: 2, changeId: "b", parkedAt: "2026-12-15T00:00:00.000Z" };
    client.sql.mockResolvedValue([queued, parked]);
    const hook = createDebugHook(profiles);

    expect(await hook.pending("p1")).toEqual({ queued: [queued], parked: [parked] });
    expect(debugDatabase).toHaveBeenCalledWith("lutrel-p1", expect.any(Function));
    await expect(hook.pending("p2")).rejects.toThrow('No profile "p2" on this device');
  });

  it("downloads the database file as <name>.sqlite3, revoking its URL only later", async () => {
    vi.useFakeTimers();
    const file = new File(["SQLite format 3"], "x");
    client.getDatabaseFile.mockResolvedValue(file);
    const createObjectURL = vi.fn(() => "blob:db");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      expect(this.download).toBe("lutrel-p1.sqlite3");
      expect(this.getAttribute("href")).toBe("blob:db");
    });

    await createDebugHook(profiles).download("lutrel-p1");

    expect(createObjectURL).toHaveBeenCalledWith(file);
    expect(click).toHaveBeenCalledOnce();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:db");
  });

  it("installs itself on window", () => {
    installDebugHook(profiles);

    expect(window.lutrelDebug).toHaveProperty("list", expect.any(Function));
    delete window.lutrelDebug;
  });
});
