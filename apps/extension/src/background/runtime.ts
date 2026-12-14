import { AUTO_LOCK_PREFERENCE, CLIPBOARD_CLEAR_PREFERENCE } from "@repo/client";
import { logError } from "@repo/util";
import { ENTRY } from "../shared/entry";
import {
  isCapturedLoginMessage,
  isExtensionPage,
  isLoginFieldMessage,
  isMenuMessage,
  isPasskeyAbortMessage,
  isPasskeyCreateMessage,
  isPasskeyGetMessage,
  isPasskeyMessage,
  isPopupMessage,
  isSaveMessage,
  isSavePromptCheckMessage,
  isUnlockedChangedMessage,
  isUnlockedState,
} from "../shared/protocol";
import type { Background, BackgroundApi } from "./controller";
import { createDesktop, type Desktop, NATIVE_HOST, type NativePort } from "./desktop";
import { framedPageOf, loginFrameOf } from "./frames";
import { pairingStore } from "./pairing-store";

/** The web app's default auto-lock: the extension locks after as long without the popup. */
export const AUTO_LOCK_MS = AUTO_LOCK_PREFERENCE.fallback * 60_000;

/** The web app's default clipboard clear; at least 30 s, Chrome's shortest alarm since 120. */
export const CLIPBOARD_CLEAR_MS = CLIPBOARD_CLEAR_PREFERENCE.fallback * 1_000;

const BADGE_COLOR = "#2563eb";

export function chromeBackgroundApi(): BackgroundApi {
  return {
    session: {
      get: (key) => chrome.storage.session.get(key),
      set: (items) => chrome.storage.session.set(items),
      remove: (key) => chrome.storage.session.remove(key),
    },
    alarms: {
      create: (name, info) => chrome.alarms.create(name, info),
      clear: (name) => chrome.alarms.clear(name),
      get: (name) => chrome.alarms.get(name),
    },
    now: () => Date.now(),
    sendToFrame: (tabId, frameId, message) => chrome.tabs.sendMessage(tabId, message, { frameId }),
    randomToken: () => crypto.randomUUID(),
    setBadge: async (text) => {
      await chrome.action.setBadgeText({ text });
      if (text) await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
    },
  };
}

function connectNative(): NativePort {
  const port = chrome.runtime.connectNative(NATIVE_HOST);
  return {
    postMessage: (message) => port.postMessage(message),
    onMessage: (listener) => port.onMessage.addListener(listener),
    onDisconnect: (listener) =>
      port.onDisconnect.addListener(() => {
        // A missing host is the expected case: reading the error keeps it off the console.
        void chrome.runtime.lastError;
        listener();
      }),
    disconnect: () => port.disconnect(),
  };
}

/** The desktop app link over `runtime.connectNative`, its pairing in the extension's IndexedDB. */
export function chromeDesktop(): Desktop {
  return createDesktop({ connect: connectNative, pairing: pairingStore });
}

/**
 * Registers the background's listeners. Call it synchronously at the top level: an event that
 * wakes the background reaches only listeners registered by then.
 */
export function listen(background: Background) {
  const origin = chrome.runtime.getURL("");
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // A content script's capture: the login goes in, nothing comes back.
    if (isCapturedLoginMessage(message)) {
      const frame = loginFrameOf(sender, chrome.runtime.id);
      if (frame)
        background.captured(frame, message.capturedLogin).catch((e: unknown) => {
          logError("Keeping a captured login failed", e);
        });
      return false;
    }
    if (isSavePromptCheckMessage(message)) {
      const frame = loginFrameOf(sender, chrome.runtime.id);
      if (!frame) return false;
      background.savePromptCheck(frame).then(sendResponse, (e: unknown) => {
        logError("Checking for a save prompt failed", e);
        sendResponse(undefined);
      });
      return true;
    }
    // A content script's one message: it gets a token for its frame's menu, nothing of the vault.
    if (isLoginFieldMessage(message)) {
      const frame = loginFrameOf(sender, chrome.runtime.id);
      if (!frame) return false;
      background.loginField(frame).then(sendResponse, (e: unknown) => {
        logError("Opening the inline menu failed", e);
        sendResponse(undefined);
      });
      return true;
    }
    // A page's passkey request, relayed: a token for the frame's prompt, or the browser's own call.
    if (isPasskeyCreateMessage(message)) {
      const frame = loginFrameOf(sender, chrome.runtime.id);
      if (!frame) return false;
      background.passkeyCreate(frame, message.passkeyCreate).then(sendResponse, (e: unknown) => {
        logError("Taking a passkey request failed", e);
        sendResponse({ native: true });
      });
      return true;
    }
    if (isPasskeyGetMessage(message)) {
      const frame = loginFrameOf(sender, chrome.runtime.id);
      if (!frame) return false;
      background.passkeyGet(frame, message.passkeyGet).then(sendResponse, (e: unknown) => {
        logError("Taking a passkey sign-in failed", e);
        sendResponse({ native: true });
      });
      return true;
    }
    if (isPasskeyAbortMessage(message)) {
      const frame = loginFrameOf(sender, chrome.runtime.id);
      if (frame)
        background.passkeyAbort(frame).catch((e: unknown) => {
          logError("Dropping a passkey request failed", e);
        });
      return false;
    }
    if (!isExtensionPage(sender, chrome.runtime.id, origin)) return false;
    if (isMenuMessage(message)) {
      const from = framedPageOf(sender, chrome.runtime.id, origin, ENTRY.menu);
      if (!from) return false;
      background.handleMenu(message.menu, from).then(sendResponse, (e: unknown) => {
        logError("Inline menu request failed", e);
        sendResponse(undefined);
      });
      return true;
    }
    if (isSaveMessage(message)) {
      const from = framedPageOf(sender, chrome.runtime.id, origin, ENTRY.save);
      if (!from) return false;
      background.handleSave(message.save, from).then(sendResponse, (e: unknown) => {
        logError("Save prompt request failed", e);
        sendResponse(undefined);
      });
      return true;
    }
    if (isPasskeyMessage(message)) {
      const from = framedPageOf(sender, chrome.runtime.id, origin, ENTRY.passkey);
      if (!from) return false;
      background.handlePasskey(message.passkey, from).then(sendResponse, (e: unknown) => {
        logError("Passkey prompt request failed", e);
        sendResponse(undefined);
      });
      return true;
    }
    if (isPopupMessage(message)) {
      background.handlePopup(message.request).then(sendResponse, (e: unknown) => {
        logError("Extension request failed", e);
        sendResponse(undefined);
      });
      return true;
    }
    if (
      isUnlockedChangedMessage(message) &&
      (message.unlockedChanged === null || isUnlockedState(message.unlockedChanged))
    ) {
      background.hostChanged(message.unlockedChanged, message.seq).catch((e: unknown) => {
        logError("Keeping the unlocked state failed", e);
      });
    }
    return false;
  });
  chrome.alarms.onAlarm.addListener((alarm) => {
    background.alarm(alarm.name).catch((e: unknown) => logError("Auto-lock failed", e));
  });
  chrome.runtime.onStartup.addListener(() => {
    background.startup().catch((e: unknown) => logError("Clearing the last session failed", e));
  });
}
