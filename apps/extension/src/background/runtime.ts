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
  type UnlockedChanged,
} from "../shared/protocol";
import type { Background, BackgroundApi } from "./controller";
import { createDesktop, type Desktop, NATIVE_HOST, type NativePort } from "./desktop";
import { type FramedPageSender, framedPageOf, type LoginFrame, loginFrameOf } from "./frames";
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

type SendResponse = (response?: unknown) => void;
type Sender = chrome.runtime.MessageSender;
/** One message kind: undefined when the message is not of it, else the listener's return value. */
type Route = (message: unknown, sender: Sender, sendResponse: SendResponse) => boolean | undefined;

/** Whether the sender gets the result back, and what it gets when the work failed. */
type Answer = { fallback?: unknown };

/**
 * Logs a failure as `error`. With `answer` the result goes back (its `fallback` on a failure) and
 * the listener returns true, which keeps the channel open; without it nothing comes back.
 */
function settle(
  work: Promise<unknown>,
  error: string,
  sendResponse: SendResponse,
  answer?: Answer,
): boolean {
  if (!answer) {
    work.catch((e: unknown) => logError(error, e));
    return false;
  }
  work.then(sendResponse, (e: unknown) => {
    logError(error, e);
    sendResponse(answer.fallback);
  });
  return true;
}

/** A content script's message: only from a frame of a web page, which gets `answer` back or nothing. */
function frameRoute<M>(
  is: (message: unknown) => message is M,
  run: (frame: LoginFrame, message: M) => Promise<unknown>,
  error: string,
  answer?: Answer,
): Route {
  return (message, sender, sendResponse) => {
    if (!is(message)) return undefined;
    const frame = loginFrameOf(sender, chrome.runtime.id);
    if (!frame) return false;
    return settle(run(frame, message), error, sendResponse, answer);
  };
}

/** A framed extension page's message: only from that entry's page, framed into a web page. */
function pageRoute<M>(
  is: (message: unknown) => message is M,
  entry: string,
  run: (message: M, from: FramedPageSender) => Promise<unknown>,
  error: string,
): Route {
  return (message, sender, sendResponse) => {
    if (!is(message)) return undefined;
    const from = framedPageOf(sender, chrome.runtime.id, chrome.runtime.getURL(""), entry);
    if (!from) return false;
    return settle(run(message, from), error, sendResponse, {});
  };
}

/** The host's report, its unlocked state checked: a malformed one is dropped. */
function isUnlockedChange(message: unknown): message is UnlockedChanged {
  return (
    isUnlockedChangedMessage(message) &&
    (message.unlockedChanged === null || isUnlockedState(message.unlockedChanged))
  );
}

/** Content scripts get a token for their frame's menu or prompt, never anything of the vault. */
function contentRoutes(background: Background): Route[] {
  return [
    frameRoute(
      isCapturedLoginMessage,
      (frame, message) => background.captured(frame, message.capturedLogin),
      "Keeping a captured login failed",
    ),
    frameRoute(
      isSavePromptCheckMessage,
      (frame) => background.savePromptCheck(frame),
      "Checking for a save prompt failed",
      {},
    ),
    frameRoute(
      isLoginFieldMessage,
      (frame) => background.loginField(frame),
      "Opening the inline menu failed",
      {},
    ),
    // A page's passkey request, relayed: a token for the frame's prompt, or the browser's own call.
    frameRoute(
      isPasskeyCreateMessage,
      (frame, message) => background.passkeyCreate(frame, message.passkeyCreate),
      "Taking a passkey request failed",
      { fallback: { native: true } },
    ),
    frameRoute(
      isPasskeyGetMessage,
      (frame, message) => background.passkeyGet(frame, message.passkeyGet),
      "Taking a passkey sign-in failed",
      { fallback: { native: true } },
    ),
    frameRoute(
      isPasskeyAbortMessage,
      (frame) => background.passkeyAbort(frame),
      "Dropping a passkey request failed",
    ),
  ];
}

/** Routes for the extension's own pages, after `isExtensionPage` passed. */
function pageRoutes(background: Background): Route[] {
  return [
    pageRoute(
      isMenuMessage,
      ENTRY.menu,
      (message, from) => background.handleMenu(message.menu, from),
      "Inline menu request failed",
    ),
    pageRoute(
      isSaveMessage,
      ENTRY.save,
      (message, from) => background.handleSave(message.save, from),
      "Save prompt request failed",
    ),
    pageRoute(
      isPasskeyMessage,
      ENTRY.passkey,
      (message, from) => background.handlePasskey(message.passkey, from),
      "Passkey prompt request failed",
    ),
    (message, _sender, sendResponse) =>
      isPopupMessage(message)
        ? settle(
            background.handlePopup(message.request),
            "Extension request failed",
            sendResponse,
            {},
          )
        : undefined,
    (message, _sender, sendResponse) =>
      isUnlockedChange(message)
        ? settle(
            background.hostChanged(message.unlockedChanged, message.seq),
            "Keeping the unlocked state failed",
            sendResponse,
          )
        : undefined,
  ];
}

function firstRoute(routes: Route[], ...args: Parameters<Route>) {
  for (const route of routes) {
    const handled = route(...args);
    if (handled !== undefined) return handled;
  }
  return undefined;
}

/**
 * Registers the background's listeners. Call it synchronously at the top level: an event that
 * wakes the background reaches only listeners registered by then.
 */
export function listen(background: Background) {
  const origin = chrome.runtime.getURL("");
  const content = contentRoutes(background);
  const pages = pageRoutes(background);
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const fromContent = firstRoute(content, message, sender, sendResponse);
    if (fromContent !== undefined) return fromContent;
    if (!isExtensionPage(sender, chrome.runtime.id, origin)) return false;
    return firstRoute(pages, message, sender, sendResponse) ?? false;
  });
  chrome.alarms.onAlarm.addListener((alarm) => {
    background.alarm(alarm.name).catch((e: unknown) => logError("Auto-lock failed", e));
  });
  chrome.runtime.onStartup.addListener(() => {
    background.startup().catch((e: unknown) => logError("Clearing the last session failed", e));
  });
}
