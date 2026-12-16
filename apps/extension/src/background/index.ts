// Chrome: a DOM-less service worker, so the vault runs in the offscreen document. No dynamic
// import() here or in its chunks (service workers reject it): bundle.ts checks the build.
import { ENTRY } from "../shared/entry";
import { type HostReply, isHostReply } from "../shared/protocol";
import { createBackground, type HostLink } from "./controller";
import {
  AUTO_LOCK_MS,
  CLIPBOARD_CLEAR_MS,
  chromeBackgroundApi,
  chromeDesktop,
  listen,
} from "./runtime";

let creating: Promise<void> | null = null;

const offscreenHost: HostLink = {
  async running() {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    });
    return contexts.length > 0;
  },
  async start() {
    creating ??= chrome.offscreen
      .createDocument({
        url: ENTRY.offscreen,
        reasons: [chrome.offscreen.Reason.WORKERS, chrome.offscreen.Reason.CLIPBOARD],
        justification:
          "Runs the vault: SQLite in a worker (OPFS), key derivation and sync; clears a copied password.",
      })
      .finally(() => {
        creating = null;
      });
    await creating;
  },
  async call(request): Promise<HostReply> {
    const reply: unknown = await chrome.runtime.sendMessage({ target: "host", request });
    if (!isHostReply(reply)) throw new Error("The vault host gave no answer");
    return reply;
  },
};

listen(
  createBackground(
    chromeBackgroundApi(),
    offscreenHost,
    AUTO_LOCK_MS,
    CLIPBOARD_CLEAR_MS,
    chromeDesktop(),
  ),
);
