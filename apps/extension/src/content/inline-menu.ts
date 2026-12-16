import { MENU_CLOSE } from "../shared/protocol";
import { isLoginField } from "./fields";
import { extensionFrame, type ShownFrame, watchShown } from "./frame";

const WIDTH = 320;
const HEIGHT = 240;
const GAP = 4;

export type InlineMenuDeps = {
  /** The menu page's URL (`menu/index.html`), opened with the frame's token as its hash. */
  menuUrl: string;
  /** Tells the background a login field has focus; the token for the menu, or undefined. */
  report: () => Promise<string | undefined>;
};

export type InlineMenu = {
  /** The field the open menu belongs to, while it is on the page. */
  anchor(): HTMLInputElement | undefined;
  /** The open menu's iframe and how long it was shown, for the background's check before a fill. */
  shown(): ShownFrame | undefined;
  close(): void;
  stop(): void;
};

function inputOf(event: Event): HTMLInputElement | undefined {
  const target = event.composedPath()[0] as Partial<Element> | undefined;
  return target?.localName === "input" ? (target as HTMLInputElement) : undefined;
}

/**
 * Opens the inline menu (an extension page in an iframe, see apps/extension/CLAUDE.md) under a
 * login field the user focuses or clicks; closes it when focus leaves, on Escape or on the menu's
 * word. It holds no login: the menu asks the background for them itself.
 */
export function startInlineMenu(doc: Document, deps: InlineMenuDeps): InlineMenu {
  const view = doc.defaultView;
  let anchor: HTMLInputElement | undefined;
  let frame: HTMLIFrameElement | undefined;
  let shown: ShownFrame | undefined;
  let attempt = 0;
  let pending: number | undefined;
  const watch = view ? new view.MutationObserver(() => schedule()) : undefined;

  function close() {
    attempt += 1;
    if (pending !== undefined) view?.cancelAnimationFrame(pending);
    pending = undefined;
    watch?.disconnect();
    shown?.stop();
    shown = undefined;
    frame?.remove();
    frame = undefined;
    anchor = undefined;
  }

  // Busy pages mutate, scroll and resize many times a frame: one layout read per frame is enough.
  function schedule() {
    if (pending !== undefined || !frame || !view) return;
    pending = view.requestAnimationFrame(() => {
      pending = undefined;
      place();
    });
  }

  function place() {
    if (!anchor || !frame || !view) return;
    if (!anchor.isConnected || !frame.isConnected) return close();
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(Math.max(rect.width, WIDTH), view.innerWidth - 2 * GAP);
    const roomBelow = view.innerHeight - rect.bottom - GAP;
    const roomAbove = rect.top - GAP;
    // A small frame (a login iframe) clips what overflows it: shorten the menu to the larger side.
    const above = roomBelow < HEIGHT && roomAbove > roomBelow;
    const height = Math.max(0, Math.min(HEIGHT, above ? roomAbove : roomBelow));
    const top = above ? rect.top - GAP - height : rect.bottom + GAP;
    const left = Math.max(GAP, Math.min(rect.left, view.innerWidth - width - GAP));
    frame.style.setProperty("top", `${top}px`, "important");
    frame.style.setProperty("height", `${height}px`, "important");
    frame.style.setProperty("left", `${left}px`, "important");
    frame.style.setProperty("width", `${width}px`, "important");
  }

  async function open(input: HTMLInputElement) {
    if (input === anchor) return;
    close();
    anchor = input;
    const mine = attempt;
    const token = await deps.report().catch(() => undefined);
    if (mine !== attempt) return;
    if (!token) return close();
    const iframe = extensionFrame(doc, deps.menuUrl, token, { height: `${HEIGHT}px` });
    doc.documentElement.append(iframe);
    frame = iframe;
    watch?.observe(doc.documentElement, { childList: true, subtree: true });
    place();
    shown = watchShown(iframe);
  }

  function onFocus(event: Event) {
    const target = event.composedPath()[0];
    if (frame && target === frame) return;
    const input = inputOf(event);
    if (input && isLoginField(input)) void open(input);
    else close();
  }

  function onPointerDown(event: Event) {
    const target = event.composedPath()[0];
    if (frame && target === frame) return;
    const input = inputOf(event);
    // A click on the field reopens a menu closed with Escape.
    if (input && isLoginField(input)) void open(input);
    else close();
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === "Escape" && frame) close();
  }

  function onMessage(event: MessageEvent) {
    // Only the menu's own frame: the page can post this too, but it can only close the menu.
    if (frame && event.source === frame.contentWindow && event.data === MENU_CLOSE) close();
  }

  const onMove = () => schedule();
  doc.addEventListener("focusin", onFocus, true);
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("keydown", onKey, true);
  view?.addEventListener("message", onMessage);
  view?.addEventListener("scroll", onMove, { capture: true, passive: true });
  view?.addEventListener("resize", onMove);

  return {
    anchor: () => (anchor?.isConnected ? anchor : undefined),
    shown: () => shown,
    close,
    stop() {
      close();
      doc.removeEventListener("focusin", onFocus, true);
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("keydown", onKey, true);
      view?.removeEventListener("message", onMessage);
      view?.removeEventListener("scroll", onMove, { capture: true });
      view?.removeEventListener("resize", onMove);
    },
  };
}
