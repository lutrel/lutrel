import { PASSKEY_PROMPT_CLOSE, SAVE_PROMPT_CLOSE } from "../shared/protocol";
import { extensionFrame, type ShownFrame, watchShown } from "./frame";

const WIDTH = 360;
const SAVE_HEIGHT = 136;
const PASSKEY_HEIGHT = 168;
const GAP = 12;

export type SavePrompt = {
  /** Frames the prompt with the background's token, in place of one already open. */
  open(token: string): void;
  /** The open prompt's iframe and how long it was shown, for the background's check before a save. */
  shown(): ShownFrame | undefined;
  close(): void;
  stop(): void;
};

type PromptOptions = {
  height: number;
  /** What the prompt posts to have its frame closed. */
  closeMessage: string;
  /** The prompt closed itself (its close message), not the content script. */
  onClosed?: () => void;
};

/**
 * An extension page in an iframe in the top right of the frame's page (see apps/extension/CLAUDE.md):
 * it holds nothing; the page asks the background by its token itself.
 */
function startPrompt(doc: Document, pageUrl: string, options: PromptOptions): SavePrompt {
  const view = doc.defaultView;
  let frame: HTMLIFrameElement | undefined;
  let shown: ShownFrame | undefined;

  function close() {
    shown?.stop();
    shown = undefined;
    frame?.remove();
    frame = undefined;
  }

  function open(token: string) {
    close();
    const width = view ? Math.min(WIDTH, view.innerWidth - 2 * GAP) : WIDTH;
    frame = extensionFrame(doc, pageUrl, token, {
      top: `${GAP}px`,
      right: `${GAP}px`,
      width: `${width}px`,
      height: `${options.height}px`,
    });
    doc.documentElement.append(frame);
    shown = watchShown(frame);
  }

  function onMessage(event: MessageEvent) {
    // Only the prompt's own frame: the page can post this too, but it can only close the prompt.
    if (!frame || event.source !== frame.contentWindow || event.data !== options.closeMessage)
      return;
    close();
    options.onClosed?.();
  }

  view?.addEventListener("message", onMessage);
  return {
    open,
    shown: () => shown,
    close,
    stop() {
      close();
      view?.removeEventListener("message", onMessage);
    },
  };
}

/** The save prompt, in the top page, after a login form was submitted. */
export function startSavePrompt(doc: Document, saveUrl: string): SavePrompt {
  return startPrompt(doc, saveUrl, { height: SAVE_HEIGHT, closeMessage: SAVE_PROMPT_CLOSE });
}

/** The passkey prompt, in the frame whose page asked to create a passkey. */
export function startPasskeyPrompt(
  doc: Document,
  passkeyUrl: string,
  onClosed: () => void,
): SavePrompt {
  return startPrompt(doc, passkeyUrl, {
    height: PASSKEY_HEIGHT,
    closeMessage: PASSKEY_PROMPT_CLOSE,
    onClosed,
  });
}
