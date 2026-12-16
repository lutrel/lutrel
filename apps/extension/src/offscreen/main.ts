// Chrome's vault host: the background (service worker) has no DOM and no workers.
import { logError } from "@repo/util";
import { startHost } from "../host/start-host";
import { isExtensionPage, isHostMessage } from "../shared/protocol";

const handle = startHost((unlocked, seq) => {
  chrome.runtime
    .sendMessage({ target: "background", unlockedChanged: unlocked, seq })
    .catch((e: unknown) => logError("Telling the background about the vault failed", e));
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isHostMessage(message)) return false;
  if (!isExtensionPage(sender, chrome.runtime.id, chrome.runtime.getURL(""))) return false;
  handle(message.request).then(sendResponse, (e: unknown) => {
    logError("Vault host request failed", e);
    sendResponse(undefined);
  });
  return true;
});
