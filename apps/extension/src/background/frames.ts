import { hostCoversPage } from "@repo/client";

/** The frame a content script reported a login field in, as the browser reported its sender. */
export type LoginFrame = {
  tabId: number;
  frameId: number;
  url: string;
  origin: string;
  /** A frame whose origin differs from the top page's (or whose top page the browser didn't say). */
  crossOrigin: boolean;
  /** The top page's origin: the frame's own for a top frame; absent when the browser didn't say. */
  topOrigin?: string;
};

/** The fields of `chrome.runtime.MessageSender` the background reads. */
export type FrameSender = {
  id?: string;
  url?: string;
  origin?: string;
  frameId?: number;
  tab?: { id?: number; url?: string };
};

function httpOrigin(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The frame of this extension's content script that sent a message, from what the browser reports
 * (never from the message); null for any other sender or a frame that isn't an http(s) page.
 */
export function loginFrameOf(sender: FrameSender, extensionId: string): LoginFrame | null {
  const tabId = sender.tab?.id;
  const { frameId, url } = sender;
  if (sender.id !== extensionId || tabId === undefined || tabId < 0) return null;
  if (frameId === undefined || frameId < 0 || !url) return null;
  const origin = httpOrigin(url);
  if (!origin) return null;
  // Chrome also reports the frame's real origin, opaque for a sandboxed frame: it must agree.
  if (sender.origin !== undefined && sender.origin !== origin) return null;
  const tabUrl = frameId === 0 ? url : sender.tab?.url;
  const topOrigin = tabUrl ? httpOrigin(tabUrl) : undefined;
  return {
    tabId,
    frameId,
    url,
    origin,
    crossOrigin: frameId !== 0 && topOrigin !== origin,
    ...(topOrigin && { topOrigin }),
  };
}

/**
 * Whether the top page at `pageOrigin` is on the site of the captured page: the same host or one
 * covering the other (`hostCoversPage`), never http after https. Not siblings: without the public
 * suffix list their parent may be a hosting domain shared by strangers (`github.io`).
 */
export function onCapturedSite(capturedOrigin: string | undefined, pageOrigin: string): boolean {
  if (!capturedOrigin) return false;
  const captured = new URL(capturedOrigin);
  const page = new URL(pageOrigin);
  if (captured.protocol === "https:" && page.protocol !== "https:") return false;
  return (
    hostCoversPage(captured.hostname, page.hostname) ||
    hostCoversPage(page.hostname, captured.hostname)
  );
}

/** Where an extension page framed into a web page runs: its tab and its own frame (never the top). */
export type FramedPageSender = { tabId: number; frameId: number };

/**
 * The tab and frame of an extension page framed into a web page (`path`: the inline menu or the
 * save prompt); null for any other sender. Chrome frames it under its dynamic URL
 * (`use_dynamic_url`, `runtime.getURL` returns that) and redirects it to the extension's own origin.
 */
export function framedPageOf(
  sender: FrameSender,
  extensionId: string,
  extensionOrigin: string,
  path: string,
): FramedPageSender | null {
  const tabId = sender.tab?.id;
  const { frameId } = sender;
  if (sender.id !== extensionId || tabId === undefined || tabId < 0) return null;
  if (frameId === undefined || frameId <= 0) return null;
  const url = sender.url?.split(/[?#]/)[0];
  return url === new URL(path, extensionOrigin).href ? { tabId, frameId } : null;
}
