// Firefox: the background is an event page with a DOM, so the vault runs right here.
import { startHost } from "../host/start-host";
import type { HostReply, HostRequest } from "../shared/protocol";
import { createBackground } from "./controller";
import {
  AUTO_LOCK_MS,
  CLIPBOARD_CLEAR_MS,
  chromeBackgroundApi,
  chromeDesktop,
  listen,
} from "./runtime";

let host: ((request: HostRequest) => Promise<HostReply>) | null = null;

const background = createBackground(
  chromeBackgroundApi(),
  {
    running: async () => host !== null,
    start: async () => {
      host ??= startHost((unlocked, seq) => {
        void background.hostChanged(unlocked, seq);
      });
    },
    call: async (request) => {
      if (!host) throw new Error("The vault host isn't running");
      return await host(request);
    },
  },
  AUTO_LOCK_MS,
  CLIPBOARD_CLEAR_MS,
  chromeDesktop(),
);

listen(background);
