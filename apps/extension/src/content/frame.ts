import { type FrameShownReply, MIN_VISIBLE_MS } from "../shared/protocol";

// Important, so the page's own CSS (`iframe { display: none }` and the like) can't restyle it.
const FRAME_STYLE: Record<string, string> = {
  position: "fixed",
  "z-index": "2147483647",
  display: "block",
  visibility: "visible",
  opacity: "1",
  filter: "none",
  "clip-path": "none",
  mask: "none",
  "mix-blend-mode": "normal",
  "pointer-events": "auto",
  margin: "0",
  padding: "0",
  border: "none",
  "border-radius": "12px",
  "box-shadow": "0 8px 24px rgb(0 0 0 / 0.2)",
  "color-scheme": "normal",
  background: "transparent",
  transform: "none",
  "max-width": "none",
  "max-height": "none",
};

/** How often an open frame is checked; style changes of the frame or the root are seen at once. */
const SAMPLE_MS = 50;

/** Elements the browser paints above every z-index. */
const TOP_LAYER = [":modal", ":popover-open", ":fullscreen"];

/**
 * An iframe of one of the extension's pages framed into web pages (`pageUrl`), opened with the
 * background's token as its hash, styled against the page's CSS. Not yet on the page.
 */
export function extensionFrame(
  doc: Document,
  pageUrl: string,
  token: string,
  style: Record<string, string>,
): HTMLIFrameElement {
  const iframe = doc.createElement("iframe");
  // Chrome's dynamic URL (use_dynamic_url) is refused under a page's COEP unless the frame is credentialless.
  iframe.setAttribute("credentialless", "");
  iframe.src = `${pageUrl}#${encodeURIComponent(token)}`;
  iframe.title = "Lutrel";
  for (const [name, value] of Object.entries({ ...FRAME_STYLE, ...style }))
    iframe.style.setProperty(name, value, "important");
  return iframe;
}

const unset = (value: string, initial: string) => value === "" || value === initial;

function overlaps(a: DOMRect, b: DOMRect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function topLayer(doc: Document): Element[] {
  return TOP_LAYER.flatMap((selector) => {
    try {
      return [...doc.querySelectorAll(selector)];
    } catch {
      // An engine that doesn't know the pseudo-class has no such top layer either.
      return [];
    }
  });
}

/** Shown as styled: displayed, visible and taking clicks. */
function displayed(style: CSSStyleDeclaration): boolean {
  if (style.display === "none" || style.pointerEvents === "none") return false;
  return style.visibility !== "hidden" && style.visibility !== "collapse";
}

/** Not faded, filtered, clipped, masked or blended into the page. */
function unaltered(style: CSSStyleDeclaration): boolean {
  return (
    unset(style.opacity, "1") &&
    unset(style.filter, "none") &&
    unset(style.getPropertyValue("clip-path"), "none") &&
    unset(style.getPropertyValue("mask-image"), "none") &&
    unset(style.getPropertyValue("mix-blend-mode"), "normal")
  );
}

/** The elements painted above `frame`: positioned later siblings and the top layer. */
function paintedAbove(frame: HTMLIFrameElement, view: Window): Element[] {
  const later: Element[] = [];
  for (let next = frame.nextElementSibling; next; next = next.nextElementSibling) {
    const style = view.getComputedStyle(next);
    if (style.display !== "none" && !unset(style.position, "static")) later.push(next);
  }
  const layered = topLayer(frame.ownerDocument).filter((el) => el !== frame && !el.contains(frame));
  return [...later, ...layered];
}

/**
 * Whether the page shows `frame` as the content script styled it: still a child of the root, not
 * hidden, faded, filtered, clipped or masked (nor the root), and not covered by an element painted
 * above it (a positioned later sibling, the root's `::after`, the top layer).
 */
export function frameShown(frame: HTMLIFrameElement): boolean {
  const doc = frame.ownerDocument;
  const view = doc.defaultView;
  const root = doc.documentElement;
  if (!view || !frame.isConnected || frame.parentElement !== root) return false;
  const own = view.getComputedStyle(frame);
  if (!displayed(own) || !unaltered(own) || !unaltered(view.getComputedStyle(root))) return false;
  const after = view.getComputedStyle(root, "::after");
  if (!unset(after.content, "none") && !unset(after.position, "static")) return false;
  const rect = frame.getBoundingClientRect();
  return !paintedAbove(frame, view).some((el) => overlaps(rect, el.getBoundingClientRect()));
}

/** An open extension frame and how long the page has shown it without a break. */
export type ShownFrame = {
  element: HTMLIFrameElement;
  /** Whether `frameShown` held, without a break seen, for at least `ms` up to now. */
  shownFor(ms: number): boolean;
  stop(): void;
};

/**
 * Watches `frame` while it is open: every `SAMPLE_MS` and on every style or class change of the
 * frame and the root (and a child added to the root), so a fade the page undoes is still seen.
 */
export function watchShown(frame: HTMLIFrameElement, now = () => performance.now()): ShownFrame {
  const view = frame.ownerDocument.defaultView;
  let since: number | undefined;
  function sample() {
    if (frameShown(frame)) since ??= now();
    else since = undefined;
  }
  const observer = view ? new view.MutationObserver(sample) : undefined;
  const root = frame.ownerDocument.documentElement;
  observer?.observe(root, { attributes: true, childList: true });
  observer?.observe(frame, { attributes: true });
  const timer = view?.setInterval(sample, SAMPLE_MS);
  sample();
  return {
    element: frame,
    shownFor(ms) {
      sample();
      return since !== undefined && now() - since >= ms;
    },
    stop() {
      observer?.disconnect();
      if (timer !== undefined) view?.clearInterval(timer);
    },
  };
}

/**
 * The content script's answer to `FrameShownMessage`: its open frame was shown for
 * `MIN_VISIBLE_MS`, and is the frame the token is bound to where the browser can say
 * (`frameIdOf`: Firefox's `runtime.getFrameId`), so a copy the page framed itself never counts.
 */
export function answerFrameShown(
  frame: ShownFrame | undefined,
  frameId: number,
  frameIdOf?: (element: Element) => number,
): FrameShownReply {
  if (!frame) return { shown: false };
  if (frameIdOf && frameIdOf(frame.element) !== frameId) return { shown: false };
  return { shown: frame.shownFor(MIN_VISIBLE_MS) };
}
