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

  it("keeps the web driver (OPFS) in a browser", async () => {
    const { result } = renderHook(() => useProfileStore());

    await expect(result.current.list()).resolves.toEqual([]);
    expect(createWebDriver).toHaveBeenCalledWith("lutrel-profiles");
    expect(invoke).not.toHaveBeenCalled();
  });
});
