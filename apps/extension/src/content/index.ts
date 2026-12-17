import { ENTRY } from "../shared/entry";
import {
  type CapturedLoginMessage,
  isExtensionPage,
  isFrameShownMessage,
  isLoginFieldReply,
  isPasskeyCreateReply,
  isPasskeyResultMessage,
  isSavePromptMessage,
  type LoginFieldMessage,
  type PasskeyAbortMessage,
  type PasskeyCreateMessage,
  type PasskeyGetMessage,
  type SavePromptCheckMessage,
} from "../shared/protocol";
import { startCapture } from "./capture";
import { handleFill } from "./fill";
import { answerFrameShown } from "./frame";
import { startInlineMenu } from "./inline-menu";
import { startPasskeyBridge } from "./passkey-bridge";
import { startPasskeyPrompt, startSavePrompt } from "./save-prompt";

// The content script says "login field here" (and gets a token for the menu iframe back), reports
// a submitted login (and gets nothing back), and receives the one login (or its TOTP code) the
// user chose in the popup or the inline menu. It never gets a login list or a stored password.
const extension = { id: chrome.runtime.id, origin: chrome.runtime.getURL("") };
const isTop = window.top === window;

type FirefoxRuntime = { getFrameId?: (target: Element) => number };
// Only Firefox tells an iframe's frame id; on Chrome the pages' IntersectionObserver v2 checks it.
const firefoxRuntime = (globalThis as { browser?: { runtime?: FirefoxRuntime } }).browser?.runtime;
const getFrameId = firefoxRuntime?.getFrameId?.bind(firefoxRuntime);
const frameIdOf = getFrameId
  ? (element: Element) => {
      try {
        return getFrameId(element);
      } catch {
        return -1;
      }
    }
  : undefined;

const menu = startInlineMenu(document, {
  menuUrl: chrome.runtime.getURL(ENTRY.menu),
  async report() {
    const message: LoginFieldMessage = { target: "background", loginField: true };
    const reply: unknown = await chrome.runtime.sendMessage(message);
    return isLoginFieldReply(reply) ? reply.token : undefined;
  },
});

startCapture(document, (capturedLogin) => {
  const message: CapturedLoginMessage = { target: "background", capturedLogin };
  chrome.runtime.sendMessage(message).catch(() => undefined);
});

// Only the top page shows the save prompt, for a login submitted in any of its frames.
const savePrompt = isTop ? startSavePrompt(document, chrome.runtime.getURL(ENTRY.save)) : undefined;

function checkSavePrompt() {
  const check: SavePromptCheckMessage = { target: "background", savePromptCheck: true };
  chrome.runtime.sendMessage(check).then(
    (reply: unknown) => {
      if (isLoginFieldReply(reply)) savePrompt?.open(reply.token);
    },
    () => undefined,
  );
}

// A sign-in usually navigates: the prompt for a login submitted on the last page opens here.
if (savePrompt) checkSavePrompt();

function abortPasskey() {
  const message: PasskeyAbortMessage = { target: "background", passkeyAbort: true };
  chrome.runtime.sendMessage(message).catch(() => undefined);
}

async function askForPasskey(message: PasskeyCreateMessage | PasskeyGetMessage) {
  const reply: unknown = await chrome.runtime.sendMessage(message);
  return isPasskeyCreateReply(reply) ? reply : undefined;
}

const passkeyPrompt = startPasskeyPrompt(document, chrome.runtime.getURL(ENTRY.passkey), () =>
  passkeys.closed(),
);

// The page-world wrapper's requests; this frame's own prompt asks the background for the rest.
const passkeys = startPasskeyBridge(window, {
  prompt: passkeyPrompt,
  abort: abortPasskey,
  create: (request) =>
    askForPasskey({ target: "background", passkeyCreate: request } satisfies PasskeyCreateMessage),
  get: (request) =>
    askForPasskey({ target: "background", passkeyGet: request } satisfies PasskeyGetMessage),
});

type Sender = chrome.runtime.MessageSender;
type SendResponse = (response?: unknown) => void;

/** A message only the extension's own pages send: true once it was of that kind, from them or not. */
function fromExtension<M>(
  is: (message: unknown) => message is M,
  run: (message: M, sendResponse: SendResponse) => void,
) {
  return (message: unknown, sender: Sender, sendResponse: SendResponse) => {
    if (!is(message)) return false;
    if (isExtensionPage(sender, extension.id, extension.origin)) run(message, sendResponse);
    return true;
  };
}

const extensionMessages = [
  fromExtension(isFrameShownMessage, (message, sendResponse) => {
    const { page, frameId } = message.frameShown;
    const prompts = { menu, save: savePrompt, passkey: passkeyPrompt };
    sendResponse(answerFrameShown(prompts[page]?.shown(), frameId, frameIdOf));
  }),
  fromExtension(isPasskeyResultMessage, (message) => {
    const { token, result } = message.passkeyResult;
    passkeys.deliver(token, result);
  }),
  fromExtension(isSavePromptMessage, () => {
    if (savePrompt) checkSavePrompt();
  }),
];

/** The one login (or code) the popup or the menu chose, filled into this frame. */
function fill(message: unknown, sender: Sender, sendResponse: SendResponse) {
  const reply = handleFill(message, sender, extension, document, menu.anchor());
  if (reply) sendResponse(reply);
  if (reply?.filled) menu.close();
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handled = extensionMessages.some((handle) => handle(message, sender, sendResponse));
  if (!handled) fill(message, sender, sendResponse);
  return false;
});
