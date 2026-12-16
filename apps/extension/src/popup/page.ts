import type { Credentials, FillCodeMessage, FillMessage, FillReply } from "../shared/protocol";

/** The current tab's page when it can be filled: an http(s) page. */
export type Page = {
  tabId: number;
  url: string;
  origin: string;
  host: string;
  /** The host permission that lets the content script run there (match patterns take no port). */
  pattern: string;
};

export function pageOf(tabId: number, url: string | undefined): Page | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return {
      tabId,
      url,
      origin: parsed.origin,
      host: parsed.hostname,
      pattern: `${parsed.protocol}//${parsed.hostname}/*`,
    };
  } catch {
    return null;
  }
}

/** The active tab; its URL is readable through `activeTab`, granted by the click that opened the popup. */
export async function currentPage(): Promise<Page | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id === undefined ? null : pageOf(tab.id, tab.url);
}

/** Firefox (and Chrome's "on click" site access) can withhold a site from the content script. */
export async function canFill(page: Page): Promise<boolean> {
  return await chrome.permissions.contains({ origins: [page.pattern] });
}

/** Must run straight in the click handler: the browser asks only from a user action. */
export function requestFillAccess(page: Page): Promise<boolean> {
  return chrome.permissions.request({ origins: [page.pattern] });
}

export type FillOutcome = "filled" | "no_form" | "moved" | "no_script";

/** Hands the one chosen login to the content script of the tab's top frame. */
export async function fillPage(page: Page, credentials: Credentials): Promise<FillOutcome> {
  return await sendFill(page, {
    target: "content",
    fill: { ...credentials, origin: page.origin },
  });
}

/** Hands one login's current TOTP code to the content script of the tab's top frame. */
export async function fillCodeOnPage(page: Page, code: string): Promise<FillOutcome> {
  return await sendFill(page, { target: "content", fillCode: { code, origin: page.origin } });
}

async function sendFill(page: Page, message: FillMessage | FillCodeMessage): Promise<FillOutcome> {
  try {
    const reply: FillReply | undefined = await chrome.tabs.sendMessage(page.tabId, message, {
      frameId: 0,
    });
    if (reply?.filled) return "filled";
    return reply?.reason === "moved" ? "moved" : "no_form";
  } catch {
    // No content script in the tab: opened before the extension was installed or allowed there.
    return "no_script";
  }
}
