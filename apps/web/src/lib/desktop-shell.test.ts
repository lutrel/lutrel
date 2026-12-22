import { generateSecretKey, isPrfSupported } from "@repo/crypto";
import { toBase64 } from "@repo/util";
import { focusManager } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  biometricName,
  biometricSupport,
  clearClipboardAfter,
  closeQuickAccess,
  DESKTOP_SESSION_STORED_EVENT,
  desktopDeviceName,
  desktopSecretKeys,
  installBlankLinkHandler,
  installDesktopShell,
  isDesktopShell,
  isQuickAccessWindow,
  openUrl,
  QUICK_ACCESS_WINDOW,
  useDesktopSessionStored,
} from "./desktop-shell";

vi.mock("@repo/crypto", async (importActual) => ({
  ...(await importActual<object>()),
  isPrfSupported: vi.fn(async () => true),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("_blank links", () => {
  function clickLink(href: string, target = "_blank", type = "click", button = 0) {
    const a = document.createElement("a");
    a.href = href;
    a.target = target;
    document.body.append(a);
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button });
    a.dispatchEvent(event);
    a.remove();
    return event;
  }

  it("opens an http(s) link in the browser and keeps the webview where it is", () => {
    vi.mocked(invoke).mockResolvedValue(undefined);
    vi.mocked(invoke).mockClear();
    const uninstall = installBlankLinkHandler();
    const event = clickLink("https://example.com/login");
    expect(event.defaultPrevented).toBe(true);
    expect(invoke).toHaveBeenCalledWith("open_url", { url: "https://example.com/login" });

    vi.mocked(invoke).mockClear();
    expect(clickLink("https://example.com/", "_self").defaultPrevented).toBe(false);
    expect(clickLink("mailto:a@example.com").defaultPrevented).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
    uninstall();
  });

  it("opens a middle-clicked http(s) link in the browser", () => {
    vi.mocked(invoke).mockResolvedValue(undefined);
    vi.mocked(invoke).mockClear();
    const uninstall = installBlankLinkHandler();
    const event = clickLink("https://example.com/a", "_self", "auxclick", 1);
    expect(event.defaultPrevented).toBe(true);
    expect(invoke).toHaveBeenCalledWith("open_url", { url: "https://example.com/a" });

    vi.mocked(invoke).mockClear();
    expect(clickLink("https://example.com/", "_self", "auxclick", 2).defaultPrevented).toBe(false);
    expect(clickLink("mailto:a@example.com", "_blank", "auxclick", 1).defaultPrevented).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
    uninstall();
  });

  it("is left alone in the plain web app", () => {
    vi.mocked(invoke).mockClear();
    installDesktopShell();
    expect(clickLink("https://example.com/", "_blank", "auxclick", 1).defaultPrevented).toBe(false);
    expect(clickLink("https://example.com/").defaultPrevented).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("desktop shell", () => {
  it("writes and deletes a profile's secret key through the keychain commands", async () => {
    const secretKey = generateSecretKey();
    vi.mocked(invoke).mockResolvedValue(undefined);
    vi.mocked(invoke).mockClear();

    await desktopSecretKeys.save("p-alice", secretKey);
    expect(invoke).toHaveBeenCalledWith("secret_key_write", {
      profileId: "p-alice",
      secretKey: toBase64(secretKey),
    });
    await desktopSecretKeys.clear("p-alice");
    expect(invoke).toHaveBeenCalledWith("secret_key_delete", { profileId: "p-alice" });
  });

  it("reads a profile's secret key for a login, null without an item", async () => {
    const secretKey = generateSecretKey();
    vi.mocked(invoke).mockResolvedValueOnce(toBase64(secretKey)).mockResolvedValueOnce(null);

    await expect(desktopSecretKeys.load("p-alice")).resolves.toEqual(secretKey);
    expect(invoke).toHaveBeenCalledWith("secret_key_read", { profileId: "p-alice" });
    await expect(desktopSecretKeys.load("p-bob")).resolves.toBeNull();
  });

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

  it("knows the quick access panel's window by its label", () => {
    const webview = (label: string) => ({ metadata: { currentWebview: { label } } });
    vi.stubGlobal("__TAURI_INTERNALS__", webview(QUICK_ACCESS_WINDOW));
    expect(isQuickAccessWindow()).toBe(false);
    vi.stubGlobal("isTauri", true);
    expect(isQuickAccessWindow()).toBe(true);
    vi.stubGlobal("__TAURI_INTERNALS__", webview("main"));
    expect(isQuickAccessWindow()).toBe(false);
    vi.stubGlobal("__TAURI_INTERNALS__", undefined);
    expect(isQuickAccessWindow()).toBe(false);
  });

  it("asks the shell to close the panel, open a website and clear the panel's copy later", async () => {
    await closeQuickAccess();
    expect(invoke).toHaveBeenCalledWith("quick_access_close");
    await openUrl("https://github.com");
    expect(invoke).toHaveBeenCalledWith("open_url", { url: "https://github.com" });
    await clearClipboardAfter(30);
    expect(invoke).toHaveBeenCalledWith("clipboard_clear_after", { seconds: 30 });
  });

  it("hears when the panel stored a session", () => {
    const onStored = vi.fn();
    const { unmount } = renderHook(() => useDesktopSessionStored(onStored));
    act(() => void window.dispatchEvent(new Event(DESKTOP_SESSION_STORED_EVENT)));
    expect(onStored).toHaveBeenCalledOnce();
    unmount();
    window.dispatchEvent(new Event(DESKTOP_SESSION_STORED_EVENT));
    expect(onStored).toHaveBeenCalledOnce();
  });

  it("asks WebAuthn in a browser", async () => {
    vi.mocked(isPrfSupported).mockResolvedValue(true);
    await expect(biometricSupport()).resolves.toBe(true);
  });

  it("names the device by the Mac's computer name", async () => {
    vi.mocked(invoke).mockResolvedValueOnce("MacBook Pro von Basti");
    await expect(desktopDeviceName()).resolves.toBe("MacBook Pro von Basti (Lutrel Desktop)");
    expect(invoke).toHaveBeenCalledWith("device_name");
    vi.mocked(invoke).mockRejectedValueOnce(new Error("no app"));
    await expect(desktopDeviceName()).resolves.toBe("Mac (Lutrel Desktop)");
  });

  // Switching apps never hides the page, so visibility alone would never tell queries to refetch.
  it("tells queries the app has the focus when its window has it", () => {
    vi.stubGlobal("isTauri", true);
    vi.mocked(invoke).mockResolvedValue(undefined);
    installDesktopShell();
    window.dispatchEvent(new Event("blur"));
    expect(focusManager.isFocused()).toBe(false);
    window.dispatchEvent(new Event("focus"));
    expect(focusManager.isFocused()).toBe(true);
    focusManager.setFocused(undefined);
  });
});
