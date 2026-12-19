import { generateSecretKey } from "@repo/crypto";
import { toBase64 } from "@repo/util";
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProfileStore } from "./use-profile-store";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const createWebDriver = vi.hoisted(() => vi.fn());
vi.mock("@repo/store/drivers/web", () => ({ createWebDriver }));

beforeEach(() => {
  invoke.mockImplementation(async (command: string) => (command === "db_exists" ? false : null));
  createWebDriver.mockImplementation(() => ({ exists: async () => false }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useProfileStore", () => {
  it("opens the desktop app's native databases in the desktop shell", async () => {
    vi.stubGlobal("isTauri", true);
    const { result } = renderHook(() => useProfileStore());

    await expect(result.current.list()).resolves.toEqual([]);
    expect(invoke).toHaveBeenCalledWith("db_exists", { name: "lutrel-profiles" });
    expect(createWebDriver).not.toHaveBeenCalled();
  });

  it("keeps a profile's secret key in the desktop app's keychain, not in its database", async () => {
    vi.stubGlobal("isTauri", true);
    const secretKey = generateSecretKey();
    const items = new Map<string, string>();
    invoke.mockImplementation(async (command: string, args: Record<string, string>) => {
      if (command === "secret_key_read") return items.get(args.profileId!) ?? null;
      if (command === "secret_key_write") return void items.set(args.profileId!, args.secretKey!);
      return command === "db_exists" ? false : null;
    });
    const { result } = renderHook(() => useProfileStore());

    await expect(result.current.loadSecretKey("p-alice")).resolves.toBeNull();
    items.set("p-alice", toBase64(secretKey));
    await expect(result.current.loadSecretKey("p-alice")).resolves.toEqual(secretKey);
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "secret_key_read",
      "secret_key_read",
    ]);
  });

  it("keeps the web driver (OPFS) in a browser", async () => {
    const { result } = renderHook(() => useProfileStore());

    await expect(result.current.list()).resolves.toEqual([]);
    expect(createWebDriver).toHaveBeenCalledWith("lutrel-profiles");
    expect(invoke).not.toHaveBeenCalled();
  });
});
