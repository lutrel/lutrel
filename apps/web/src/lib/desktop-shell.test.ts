import { isPrfSupported } from "@repo/crypto";
import { invoke } from "@tauri-apps/api/core";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  biometricName,
  biometricSupport,
  closeQuickAccess,
  isDesktopShell,
  openUrl,
  QUICK_ACCESS_CLOSE_EVENT,
  QUICK_ACCESS_OPEN_EVENT,
  useQuickAccessOpen,
} from "./desktop-shell";

vi.mock("@repo/crypto", async (importActual) => ({
  ...(await importActual<object>()),
  isPrfSupported: vi.fn(async () => true),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("desktop shell", () => {
  it("is detected by Tauri's window marker", () => {
    expect(isDesktopShell()).toBe(false);
    vi.stubGlobal("isTauri", true);
    expect(isDesktopShell()).toBe(true);
  });

  it("asks the desktop app for Touch ID instead of WebAuthn", async () => {
    vi.stubGlobal("isTauri", true);
    vi.mocked(invoke).mockResolvedValueOnce(true);
    await expect(biometricSupport()).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith("biometric_available");
    vi.mocked(invoke).mockRejectedValueOnce(new Error("no app"));
    await expect(biometricSupport()).resolves.toBe(false);
    expect(isPrfSupported).not.toHaveBeenCalled();
    expect(biometricName()).toBe("Touch ID");
  });

  it("follows the shell's quick access panel and asks it to close or open a website", async () => {
    const { result } = renderHook(() => useQuickAccessOpen());
    expect(result.current).toBe(false);
    act(() => void window.dispatchEvent(new Event(QUICK_ACCESS_OPEN_EVENT)));
    expect(result.current).toBe(true);
    act(() => void window.dispatchEvent(new Event(QUICK_ACCESS_CLOSE_EVENT)));
    expect(result.current).toBe(false);

    await closeQuickAccess();
    expect(invoke).toHaveBeenCalledWith("quick_access_close");
    await openUrl("https://github.com");
    expect(invoke).toHaveBeenCalledWith("open_url", { url: "https://github.com" });
  });

  it("asks WebAuthn in a browser", async () => {
    vi.mocked(isPrfSupported).mockResolvedValue(true);
    await expect(biometricSupport()).resolves.toBe(true);
  });
});
