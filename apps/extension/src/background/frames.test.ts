import { describe, expect, it } from "vitest";
import { ENTRY } from "../shared/entry";
import { framedPageOf, loginFrameOf, onCapturedSite } from "./frames";

const TAB = { id: 7, url: "https://example.com/account" };

describe("loginFrameOf", () => {
  it("takes the frame from the sender the browser reports", () => {
    expect(
      loginFrameOf(
        { id: "ext", url: "https://example.com/login?next=/", frameId: 0, tab: TAB },
        "ext",
      ),
    ).toEqual({
      tabId: 7,
      frameId: 0,
      url: "https://example.com/login?next=/",
      origin: "https://example.com",
      crossOrigin: false,
      topOrigin: "https://example.com",
    });
  });

  it("takes a frame's top page from the tab, when the browser says it", () => {
    const frame = { id: "ext", url: "https://sso.example.net/login", frameId: 4 };
    expect(loginFrameOf({ ...frame, tab: TAB }, "ext")?.topOrigin).toBe("https://example.com");
    expect(loginFrameOf({ ...frame, tab: { id: 7 } }, "ext")?.topOrigin).toBeUndefined();
  });

  it.each([
    ["a same-origin frame", "https://example.com/frame", TAB, false],
    ["a frame from another origin", "https://sso.example.net/login", TAB, true],
    ["a frame of the same host over another port", "https://example.com:8443/", TAB, true],
    ["a frame whose top page the browser didn't say", "https://example.com/frame", { id: 7 }, true],
  ])("marks %s", (_, url, tab, crossOrigin) => {
    expect(loginFrameOf({ id: "ext", url, frameId: 4, tab }, "ext")?.crossOrigin).toBe(crossOrigin);
  });

  it("uses Chrome's origin only when it agrees with the URL (a sandboxed frame's is opaque)", () => {
    const sender = { id: "ext", url: "https://example.com/", frameId: 0, tab: TAB };
    expect(loginFrameOf({ ...sender, origin: "https://example.com" }, "ext")).not.toBeNull();
    expect(loginFrameOf({ ...sender, origin: "null" }, "ext")).toBeNull();
  });

  it.each([
    ["another extension", { id: "other", url: "https://example.com/", frameId: 0, tab: TAB }],
    ["a sender without a tab", { id: "ext", url: "https://example.com/", frameId: 0 }],
    [
      "an extension page",
      { id: "ext", url: "chrome-extension://ext/popup.html", frameId: 0, tab: TAB },
    ],
    ["a page that isn't http(s)", { id: "ext", url: "file:///login.html", frameId: 0, tab: TAB }],
    ["a sender without a frame", { id: "ext", url: "https://example.com/", tab: TAB }],
    ["a sender without a URL", { id: "ext", frameId: 0, tab: TAB }],
  ])("refuses %s", (_, sender) => {
    expect(loginFrameOf(sender, "ext")).toBeNull();
  });
});

describe("framedPageOf", () => {
  const ORIGIN = "chrome-extension://ext/";
  const MENU = `${ORIGIN}${ENTRY.menu}`;

  it("takes the tab and frame of this extension's menu page", () => {
    expect(
      framedPageOf(
        { id: "ext", url: `${MENU}#token`, frameId: 5, tab: TAB },
        "ext",
        ORIGIN,
        ENTRY.menu,
      ),
    ).toEqual({ tabId: 7, frameId: 5 });
  });

  it("takes the page under the extension's own origin, where Chrome redirects its dynamic URL", () => {
    const sender = { id: "ext", url: `${MENU}#token`, frameId: 5, tab: TAB };
    expect(framedPageOf(sender, "ext", ORIGIN, ENTRY.menu)).toEqual({ tabId: 7, frameId: 5 });
    const dynamic = { ...sender, url: "chrome-extension://session-guid/menu/index.html#token" };
    expect(framedPageOf(dynamic, "ext", ORIGIN, ENTRY.menu)).toBeNull();
  });

  it.each([
    [
      "the popup",
      { id: "ext", url: "chrome-extension://ext/popup/index.html", frameId: 5, tab: TAB },
    ],
    ["a menu without a tab", { id: "ext", url: MENU, frameId: 5 }],
    ["a menu without a frame", { id: "ext", url: MENU, tab: TAB }],
    ["a menu opened as the tab's top page", { id: "ext", url: MENU, frameId: 0, tab: TAB }],
    ["another extension", { id: "other", url: MENU, frameId: 5, tab: TAB }],
    ["a web page", { id: "ext", url: "https://example.com/menu/index.html", frameId: 5, tab: TAB }],
  ])("refuses %s", (_, sender) => {
    expect(framedPageOf(sender, "ext", ORIGIN, ENTRY.menu)).toBeNull();
  });
});

describe("onCapturedSite", () => {
  it.each([
    ["the same origin", "https://example.com", "https://example.com", true],
    ["a subdomain of the captured host", "https://example.com", "https://app.example.com", true],
    ["a domain above it", "https://login.example.com", "https://example.com", true],
    ["https after http", "http://example.com", "https://example.com", true],
    ["a sibling host", "https://login.example.com", "https://app.example.com", false],
    ["a sibling on a hosting domain", "https://alice.github.io", "https://bob.github.io", false],
    ["another site", "https://example.com", "https://evil.test", false],
    ["a lookalike suffix", "https://example.com", "https://notexample.com", false],
    ["http after https", "https://example.com", "http://example.com", false],
    ["a capture without a top page", undefined, "https://example.com", false],
  ])("%s", (_, captured, page, expected) => {
    expect(onCapturedSite(captured, page)).toBe(expected);
  });
});
