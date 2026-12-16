import {
  isPasskeyCreateRequest,
  isPasskeyGetRequest,
  type PasskeyCreateReply,
} from "../shared/protocol";
import {
  BRIDGE_CONTENT,
  BRIDGE_PAGE,
  type ContentBridgeMessage,
  type PageBridgeMessage,
  type PasskeyCreateRequest,
  type PasskeyGetRequest,
  type PasskeyResult,
} from "../shared/webauthn-bridge";
import type { SavePrompt } from "./save-prompt";

const MAX_ID_LENGTH = 64;

export type PasskeyBridgeDeps = {
  /** Relays the request to the background: the prompt's token, or the browser's own `create`. */
  create(request: PasskeyCreateRequest): Promise<PasskeyCreateReply | undefined>;
  /** The same for a sign-in (`navigator.credentials.get`). */
  get(request: PasskeyGetRequest): Promise<PasskeyCreateReply | undefined>;
  /** Tells the background the page dropped its request. */
  abort(): void;
  prompt: Pick<SavePrompt, "open" | "close">;
};

export type PasskeyBridge = {
  /** The background's end of the request with `token`; false for another one. */
  deliver(token: string, result: PasskeyResult): boolean;
  /** The prompt closed itself (it found its request gone): the page's call is cancelled. */
  closed(): void;
  stop(): void;
};

function isPageMessage(data: unknown): data is PageBridgeMessage {
  if (typeof data !== "object" || data === null) return false;
  const message = data as Partial<Record<string, unknown>>;
  return (
    message.bridge === BRIDGE_PAGE &&
    typeof message.id === "string" &&
    message.id.length > 0 &&
    message.id.length <= MAX_ID_LENGTH &&
    ("create" in message || "get" in message || message.abort === true)
  );
}

/**
 * The content script's side of the page-world wrapper (content/webauthn.ts): one request at a
 * time, from this window only. It checks the request, asks the background for a prompt token and
 * frames the prompt; the page gets back only how the request ended.
 */
export function startPasskeyBridge(win: Window, deps: PasskeyBridgeDeps): PasskeyBridge {
  let current: { id: string; token?: string } | undefined;
  const post = (message: ContentBridgeMessage) => win.postMessage(message, "/");
  const settle = (id: string, result: PasskeyResult) =>
    post({ bridge: BRIDGE_CONTENT, id, result });

  function end(result: PasskeyResult) {
    if (!current) return;
    const { id } = current;
    current = undefined;
    deps.prompt.close();
    settle(id, result);
  }

  /** The background's token for a request this script checked; undefined for one it doesn't take. */
  function relay(message: PageBridgeMessage) {
    if ("create" in message)
      return isPasskeyCreateRequest(message.create) ? deps.create(message.create) : undefined;
    if ("get" in message)
      return isPasskeyGetRequest(message.get) ? deps.get(message.get) : undefined;
    return undefined;
  }

  async function start(message: PageBridgeMessage) {
    const { id } = message;
    // The wrapper resends until it hears back.
    if (current?.id === id) return;
    post({ bridge: BRIDGE_CONTENT, id, ack: true });
    end({ error: "NotAllowedError" });
    const asked = relay(message);
    if (!asked) return settle(id, { native: true });
    current = { id };
    const reply = await asked.catch(() => undefined);
    // Aborted or replaced meanwhile.
    if (current?.id !== id) return;
    if (!reply || !("token" in reply)) {
      current = undefined;
      return settle(id, { native: true });
    }
    current.token = reply.token;
    deps.prompt.open(reply.token);
  }

  function abort(id: string) {
    if (current?.id !== id) return;
    current = undefined;
    deps.prompt.close();
    deps.abort();
  }

  function onMessage(event: MessageEvent) {
    if (event.source !== win || !isPageMessage(event.data)) return;
    const message = event.data;
    if ("abort" in message) abort(message.id);
    else void start(message);
  }

  win.addEventListener("message", onMessage);
  return {
    deliver(token, result) {
      if (current?.token === undefined || current.token !== token) return false;
      end(result);
      return true;
    },
    closed() {
      if (!current) return;
      const { id } = current;
      current = undefined;
      settle(id, { error: "NotAllowedError" });
      deps.abort();
    },
    stop() {
      win.removeEventListener("message", onMessage);
    },
  };
}
