import {
  type BiometricAuthenticator,
  BiometricGoneError,
  deviceNameFromComputerName,
  flushClipboardClear,
  setBiometricAuthenticator,
} from "@repo/client";
import {
  desktopDeviceKey,
  desktopDevicePublicKey,
  isPrfSupported,
  signDesktopDeviceLogin,
  unwrapAccountKeyWithPrf,
  wipe,
  wrapAccountKeyWithPrf,
} from "@repo/crypto";
import { DESKTOP_KEY_ALG } from "@repo/schema";
import {
  type LoginBundleStorage,
  type OpenDatabase,
  type SecretKeyStorage,
  setLoginBundleStorage,
} from "@repo/store";
import { createIpcDriver } from "@repo/store/drivers/ipc";
import { fromBase64, logError, toBase64 } from "@repo/util";
import { focusManager } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

/** Sent by the desktop app (`apps/desktop`) when its window closes to the tray: see apps/desktop/CLAUDE.md. */
export const DESKTOP_LOCK_EVENT = "lutrel:desktop-lock";

/** Sent when the app is asked to quit (tray, Cmd+Q): the page clears a copied secret, then calls `app_quit`. */
export const DESKTOP_QUIT_EVENT = "lutrel:desktop-quit";

/** The desktop app's quick access panel (apps/desktop/CLAUDE.md, Quick access) is a window of its own, this
 * label's. Blur: it lost the focus, the page decides whether to close it. */
export const QUICK_ACCESS_WINDOW = "quick-access";
export const QUICK_ACCESS_BLUR_EVENT = "lutrel:quick-access-blur";

/** Sent to the main window when the quick access panel stored a session (its unlock): a locked page restores it. */
export const DESKTOP_SESSION_STORED_EVENT = "lutrel:desktop-session-stored";

/** The browser extension asks to pair with the desktop app (docs/architecture/native-messaging.md, Pairing):
 * the shell opens the sheet with `NATIVE_PAIRING_EVENT` and ends it with `NATIVE_PAIRING_END_EVENT`. */
export const NATIVE_PAIRING_EVENT = "lutrel:native-pairing";
export const NATIVE_PAIRING_END_EVENT = "lutrel:native-pairing-end";

/** Tauri marks its webview with `window.isTauri`. */
export function isDesktopShell(): boolean {
  return (globalThis as { isTauri?: unknown }).isTauri === true;
}

type TauriInternals = { metadata?: { currentWebview?: { label?: string } } };

/** The page runs in the quick access panel's window. Reads what `getCurrentWebview()` reads, without pulling
 * the window API into the entry chunk. */
export function isQuickAccessWindow(): boolean {
  if (!isDesktopShell()) return false;
  const internals = (globalThis as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
  return internals?.metadata?.currentWebview?.label === QUICK_ACCESS_WINDOW;
}

/** WebAuthn PRF needs the HTTPS rpId domain, which the desktop app's `tauri://localhost` never
 * is (PB-115 spike): there Touch ID unlocks through the app's keychain instead. */
export function biometricSupport(): Promise<boolean> {
  return isDesktopShell()
    ? invoke<boolean>("biometric_available").catch(() => false)
    : isPrfSupported();
}

/** What the unlock offers: "Unlock with Touch ID" in the desktop app. */
export function biometricName(): string {
  return isDesktopShell() ? "Touch ID" : "biometrics";
}

/** The desktop app's OS keychain, through the only commands its capability grants (apps/desktop/CLAUDE.md). */
const desktopLoginBundleStorage: LoginBundleStorage = {
  save: (profileId, bundle) => invoke("session_store", { profileId, bundle }),
  load: (profileId) => invoke<string | null>("session_load", { profileId }),
  clear: (profileId) => invoke("session_clear", { profileId }),
};

/** The profiles' secret keys in the OS keychain, never in their databases (ADR 0008 D4). The quick
 * access panel isn't granted these: its read fails, which the login takes as no stored key. */
export const desktopSecretKeys: SecretKeyStorage = {
  async load(profileId) {
    const encoded = await invoke<string | null>("secret_key_read", { profileId });
    return encoded === null ? null : fromBase64(encoded);
  },
  save: (profileId, secretKey) =>
    invoke("secret_key_write", { profileId, secretKey: toBase64(secretKey) }),
  clear: (profileId) => invoke("secret_key_delete", { profileId }),
};

async function signWithTouchIdSecret(secret: Uint8Array, challenge: Uint8Array) {
  const deviceKey = await desktopDeviceKey(secret);
  try {
    return signDesktopDeviceLogin(deviceKey, challenge);
  } finally {
    wipe(deviceKey);
  }
}

/**
 * Touch ID in the desktop app (apps/desktop/CLAUDE.md, Touch ID): a random secret per profile in a
 * keychain item only Touch ID opens wraps the account key, as a PRF output does on the web. The
 * wrapped key stays in the profile database, so neither half opens anything alone. The secret also
 * derives the device key that signs device logins (ADR 0004); the server holds its public half under
 * a random credential id.
 */
export const desktopTouchId: BiometricAuthenticator = {
  async enroll(accountKey, { profileId }) {
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const deviceKey = await desktopDeviceKey(secret);
    try {
      await invoke("biometric_enroll", { profileId, secret: toBase64(secret) });
      const material = await wrapAccountKeyWithPrf(accountKey, {
        credentialId: toBase64(crypto.getRandomValues(new Uint8Array(32))),
        prfSalt: "",
        prfOutput: secret,
      });
      const publicKey = desktopDevicePublicKey(deviceKey);
      return { material, devicePublicKey: { publicKey, algorithm: DESKTOP_KEY_ALG } };
    } finally {
      wipe(secret);
      wipe(deviceKey);
    }
  },
  async authenticate(material, { profileId, challenge }) {
    const encoded = await invoke<string | null>("biometric_unlock", { profileId });
    if (encoded === null) throw new BiometricGoneError();
    const secret = fromBase64(encoded);
    try {
      const signature = challenge && (await signWithTouchIdSecret(secret, challenge));
      const accountKey = await unwrapAccountKeyWithPrf(material, secret);
      return signature ? { accountKey, assertion: { signature } } : { accountKey };
    } finally {
      wipe(secret);
    }
  },
  forget: (profileId) => invoke("biometric_remove", { profileId }),
};

/** The desktop app's native SQLite files (apps/desktop/CLAUDE.md, Databases): sqlocal could only keep
 * them in memory on `tauri://`, which has no `SharedArrayBuffer`. */
export const openDesktopDatabase: OpenDatabase = (name) => createIpcDriver(name, invoke);

/** The webview has no new-window handler: an http(s) `_blank` link goes to the browser through `open_url`. */
export function installBlankLinkHandler(): () => void {
  // Bubble phase on purpose: a React handler that calls preventDefault keeps its click.
  const open = (event: MouseEvent, onlyBlank: boolean) => {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;
    const link = event.target.closest("a");
    if (!link || !/^https?:$/.test(link.protocol) || (onlyBlank && link.target !== "_blank"))
      return;
    event.preventDefault();
    void openUrl(link.href).catch((e: unknown) => logError("Opening the link failed", e));
  };
  const onClick = (event: MouseEvent) => open(event, true);
  // A middle-click fires auxclick, not click, and opens a new window for any link, not just _blank.
  const onAuxClick = (event: MouseEvent) => event.button === 1 && open(event, false);
  document.addEventListener("click", onClick);
  document.addEventListener("auxclick", onAuxClick);
  return () => {
    document.removeEventListener("click", onClick);
    document.removeEventListener("auxclick", onAuxClick);
  };
}

/** "MacBook Pro von Basti (Lutrel Desktop)": the Mac's computer name, or "Mac" when the shell has none. */
export const desktopDeviceName = (): Promise<string> =>
  invoke<string | null>("device_name")
    .catch(() => null)
    .then(deviceNameFromComputerName);

/** The pasteboard's change count right after a copy: `clearClipboardIfUnchanged` takes it. */
export const clipboardChangeCount = () => invoke<number>("clipboard_change_count");

/** Empties the pasteboard unless something was copied since `changeCount`; works with another app in front. */
export const clearClipboardIfUnchanged = (changeCount: number) =>
  invoke<boolean>("clipboard_clear", { changeCount });

/** The quick access panel's window goes right after its copy, and its timer with it: the shell runs the
 * auto-clear instead, unless something newer was copied by then. */
export const clearClipboardAfter = (seconds: number) =>
  invoke("clipboard_clear_after", { seconds });

/** Switching to another app never hides the page, so react-query hears of it from the window's focus. */
function installWindowFocus() {
  focusManager.setEventListener((setFocused) => {
    const onFocus = () => setFocused(true);
    const onBlur = () => setFocused(false);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  });
}

/** Before the first render: the session restore reads it on start. */
export function installDesktopShell() {
  if (!isDesktopShell()) return;
  installBlankLinkHandler();
  installWindowFocus();
  setLoginBundleStorage(desktopLoginBundleStorage);
  setBiometricAuthenticator(desktopTouchId);
}

/** Runs the pending clipboard clear before the app exits; the shell exits by itself if this never answers. */
export function useDesktopQuit() {
  useEffect(() => {
    const onQuit = () => void flushClipboardClear().finally(() => invoke("app_quit"));
    window.addEventListener(DESKTOP_QUIT_EVENT, onQuit);
    return () => window.removeEventListener(DESKTOP_QUIT_EVENT, onQuit);
  }, []);
}

/** The main window: the quick access panel stored a session (`DESKTOP_SESSION_STORED_EVENT`). */
export function useDesktopSessionStored(onStored: () => unknown) {
  useEffect(() => {
    const onEvent = () => void onStored();
    window.addEventListener(DESKTOP_SESSION_STORED_EVENT, onEvent);
    return () => window.removeEventListener(DESKTOP_SESSION_STORED_EVENT, onEvent);
  }, [onStored]);
}

export function useDesktopLock(lock: () => unknown) {
  useEffect(() => {
    const onLock = () => void lock();
    window.addEventListener(DESKTOP_LOCK_EVENT, onLock);
    return () => window.removeEventListener(DESKTOP_LOCK_EVENT, onLock);
  }, [lock]);
}

export type PairingRequest = { pairing: string; browser: string };

/** The browser label the shell's host passes on ("chrome", "firefox"), as the UI names it. */
export function browserName(browser: string): string {
  if (browser === "chrome") return "Chrome";
  if (browser === "firefox") return "Firefox";
  return "Browser";
}

export type PairedExtension = { key: string; profileId: string; browser: string; pairedAt: number };

/** Why `confirmPairing` paired nothing (the shell's `native_messaging::app` constants): the pairing is over. */
export type PairingFailure =
  | "no_pairing"
  | "code_mismatch"
  | "not_confirmed"
  | "not_stored"
  | "locked";

/** The code the extension shows, then the shell's own Touch ID prompt; rejects with a `PairingFailure`. */
export const confirmPairing = (pairing: string, code: string) =>
  invoke("native_pairing_confirm", { pairing, code });

export const cancelPairing = (pairing: string) => invoke("native_pairing_cancel", { pairing });

/** The extensions paired while this profile's vault was open: the only ones it unlocks. */
export const listPairedExtensions = (profileId: string) =>
  invoke<PairedExtension[]>("native_pairings_list", { profileId });

export const revokePairedExtension = (profileId: string, key: string) =>
  invoke("native_pairing_revoke", { profileId, key });

/** The pairing the shell asks the user to confirm, until it ends (confirmed, refused or timed out). */
export function usePairingRequest(): PairingRequest | null {
  const [request, setRequest] = useState<PairingRequest | null>(null);
  useEffect(() => {
    const onRequest = (event: Event) => setRequest((event as CustomEvent<PairingRequest>).detail);
    const onEnd = (event: Event) => {
      const { pairing } = (event as CustomEvent<{ pairing: string }>).detail;
      setRequest((current) => (current?.pairing === pairing ? null : current));
    };
    window.addEventListener(NATIVE_PAIRING_EVENT, onRequest);
    window.addEventListener(NATIVE_PAIRING_END_EVENT, onEnd);
    return () => {
      window.removeEventListener(NATIVE_PAIRING_EVENT, onRequest);
      window.removeEventListener(NATIVE_PAIRING_END_EVENT, onEnd);
    };
  }, []);
  return request;
}

/** Closes the panel's window (its page and keys go with it) and hands the focus back to the app it came from. */
export const closeQuickAccess = () => invoke("quick_access_close");

/** The panel is built hidden: the shell shows it once its page has rendered, so it appears once, fully drawn. */
export const quickAccessReady = () => invoke("quick_access_ready");

/** A website in the default browser; the shell refuses anything but http(s). */
export const openUrl = (url: string) => invoke("open_url", { url });
