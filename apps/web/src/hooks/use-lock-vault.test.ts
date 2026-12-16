import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logout = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock("@repo/client/src/util/trpc", () => ({
  useTRPC: () => ({}),
  useTRPCClient: () => ({ login: { logout: { mutate: logout } } }),
}));

const current = vi.hoisted(() => vi.fn(() => ({ entry: { profileId: "profile-alice" } })));
vi.mock("@repo/client/src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => ({ current }),
}));

const reload = vi.fn();

// The in-flight guard is module state: a fresh module per test.
let useLockVault: typeof import("./use-lock-vault").useLockVault;
let secretsStore: typeof import("@repo/store").secretsStore;
let copyToClipboard: typeof import("@repo/client").copyToClipboard;
let setLoginBundleStorage: typeof import("@repo/store").setLoginBundleStorage;

beforeEach(async () => {
  vi.resetModules();
  ({ useLockVault } = await import("./use-lock-vault"));
  ({ secretsStore, setLoginBundleStorage } = await import("@repo/store"));
  ({ copyToClipboard } = await import("@repo/client"));
  vi.spyOn(window, "location", "get").mockReturnValue({ reload } as unknown as Location);
});

afterEach(() => {
  document.body.style.visibility = "";
  document.body.inert = false;
});

function signedIn(value: boolean) {
  vi.spyOn(secretsStore, "hasServerSession", "get").mockReturnValue(value);
}

describe("useLockVault", () => {
  it("hides the page, ends the server session, then reloads", async () => {
    signedIn(true);
    logout.mockImplementation(async () => {
      expect(document.body.style.visibility).toBe("hidden");
      expect(document.body.inert).toBe(true);
      expect(reload).not.toHaveBeenCalled();
      return { ok: true };
    });
    const { result } = renderHook(() => useLockVault());

    await act(() => result.current());

    expect(logout).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads without a request when there is no server session (local / offline)", async () => {
    signedIn(false);
    const { result } = renderHook(() => useLockVault());

    await act(() => result.current());

    expect(logout).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("still reloads when the logout fails", async () => {
    signedIn(true);
    logout.mockRejectedValue(new Error("network"));
    const { result } = renderHook(() => useLockVault());

    await act(() => result.current());

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("clears a copied secret before the reload cancels its auto-clear", async () => {
    signedIn(false);
    let clipboard = "";
    const write = vi.fn(async (text: string) => {
      clipboard = text;
    });
    await copyToClipboard({ write }, "hunter2", 30);
    reload.mockImplementation(() => expect(clipboard).toBe(""));
    const { result } = renderHook(() => useLockVault());

    await act(() => result.current());

    expect(reload).toHaveBeenCalledTimes(1);
    expect(clipboard).toBe("");
  });

  it("wipes the keys before the logout, so nothing it triggers can save the session again", async () => {
    signedIn(true);
    const lockVault = vi.spyOn(secretsStore, "lockVault");
    logout.mockResolvedValue({ ok: true });
    const { result } = renderHook(() => useLockVault());

    await act(() => result.current());

    expect(lockVault).toHaveBeenCalledTimes(1);
    expect(lockVault.mock.invocationCallOrder[0]).toBeLessThan(
      logout.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("drops the desktop app's keychain session last, after the logout and before the reload", async () => {
    signedIn(true);
    let loggedOut = false;
    logout.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      loggedOut = true;
      return { ok: true };
    });
    let clearedAfterLogout = false;
    const clear = vi.fn(async () => {
      clearedAfterLogout = loggedOut;
    });
    setLoginBundleStorage({ save: vi.fn(), load: vi.fn(), clear });
    const { result } = renderHook(() => useLockVault());

    await act(() => result.current());

    expect(clear).toHaveBeenCalledWith("profile-alice");
    expect(clearedAfterLogout).toBe(true);
    expect(clear.mock.invocationCallOrder[0]).toBeLessThan(reload.mock.invocationCallOrder[0] ?? 0);
  });

  it("still reloads when the keychain session can't be dropped", async () => {
    signedIn(false);
    const clear = vi.fn(async () => {
      throw new Error("keychain");
    });
    setLoginBundleStorage({ save: vi.fn(), load: vi.fn(), clear });
    const { result } = renderHook(() => useLockVault());

    await act(() => result.current());

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("still reloads within the timeout when the keychain clear never settles", async () => {
    vi.useFakeTimers();
    try {
      signedIn(false);
      const clear = vi.fn(() => new Promise<void>(() => undefined));
      setLoginBundleStorage({ save: vi.fn(), load: vi.fn(), clear });
      const { result } = renderHook(() => useLockVault());

      const locking = act(() => result.current());
      await vi.advanceTimersByTimeAsync(1999);
      expect(reload).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await locking;

      expect(clear).toHaveBeenCalledWith("profile-alice");
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a second lock while the first is in flight", async () => {
    signedIn(true);
    logout.mockResolvedValue({ ok: true });
    const { result } = renderHook(() => useLockVault());

    await act(() => Promise.all([result.current(), result.current()]));

    expect(logout).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("ignores a lock from another caller while the first is in flight", async () => {
    signedIn(true);
    logout.mockResolvedValue({ ok: true });
    const idle = renderHook(() => useLockVault());
    const button = renderHook(() => useLockVault());

    await act(() => Promise.all([idle.result.current(), button.result.current()]));

    expect(logout).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
