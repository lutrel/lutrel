// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIN_VISIBLE_MS } from "../shared/protocol";
import { answerFrameShown, extensionFrame, frameShown, type ShownFrame, watchShown } from "./frame";

let frame: HTMLIFrameElement;
let watch: ShownFrame | undefined;

const RECT = { top: 10, left: 10, bottom: 146, right: 370, width: 360, height: 136 } as DOMRect;
const FAR = { top: 400, left: 10, bottom: 420, right: 50, width: 40, height: 20 } as DOMRect;

beforeEach(() => {
  document.body.innerHTML = "<p>page</p>";
  // jsdom computes no pseudo-elements; the root's `::after` is checked in a browser.
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) =>
    pseudo ? computed(document.createElement("i")) : computed(el),
  );
  frame = extensionFrame(document, "chrome-extension://ext/save/index.html", "tok", {});
  document.documentElement.append(frame);
  vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(RECT);
});

it("opens the extension frame credentialless, so a page's COEP doesn't refuse it", () => {
  expect(frame.hasAttribute("credentialless")).toBe(true);
});

afterEach(() => {
  watch?.stop();
  watch = undefined;
  frame.remove();
  document.documentElement.replaceChildren(document.head, document.body);
  document.documentElement.removeAttribute("style");
  vi.restoreAllMocks();
});

function later(rect: DOMRect, position = "fixed"): HTMLElement {
  const cover = document.createElement("div");
  cover.style.setProperty("position", position);
  cover.style.setProperty("pointer-events", "none");
  vi.spyOn(cover, "getBoundingClientRect").mockReturnValue(rect);
  document.documentElement.append(cover);
  return cover;
}

describe("frameShown", () => {
  it("holds for the frame as the content script styled it", () => {
    expect(frameShown(frame)).toBe(true);
  });

  it.each([
    ["faded", (el: HTMLElement) => el.style.setProperty("opacity", "0.01", "important")],
    ["hidden", (el: HTMLElement) => el.style.setProperty("visibility", "hidden", "important")],
    ["not displayed", (el: HTMLElement) => el.style.setProperty("display", "none", "important")],
    ["filtered", (el: HTMLElement) => el.style.setProperty("filter", "opacity(0)", "important")],
    ["clicked through", (el: HTMLElement) => el.style.setProperty("pointer-events", "none")],
  ])("fails for a frame the page restyled: %s", (_, restyle) => {
    restyle(frame);
    expect(frameShown(frame)).toBe(false);
  });

  it("fails when the page fades or filters the whole page around it", () => {
    document.documentElement.style.setProperty("opacity", "0.5");
    expect(frameShown(frame)).toBe(false);
    document.documentElement.style.setProperty("opacity", "1");
    document.documentElement.style.setProperty("filter", "blur(4px)");
    expect(frameShown(frame)).toBe(false);
  });

  it("fails once the page moved the frame elsewhere or removed it", () => {
    document.body.append(frame);
    expect(frameShown(frame)).toBe(false);
    frame.remove();
    expect(frameShown(frame)).toBe(false);
  });

  it("fails when a positioned element after it covers it, even one clicks pass through", () => {
    const cover = later(RECT);
    expect(frameShown(frame)).toBe(false);
    cover.remove();
    later(FAR);
    later(RECT, "static");
    expect(frameShown(frame)).toBe(true);
  });
});

describe("watchShown", () => {
  it("counts only an unbroken time shown, and sees a fade the page undid", async () => {
    const clock = { now: 0 };
    watch = watchShown(frame, () => clock.now);
    clock.now = MIN_VISIBLE_MS - 1;
    expect(watch.shownFor(MIN_VISIBLE_MS)).toBe(false);
    clock.now = MIN_VISIBLE_MS;
    expect(watch.shownFor(MIN_VISIBLE_MS)).toBe(true);

    frame.style.setProperty("opacity", "0", "important");
    await Promise.resolve();
    frame.style.setProperty("opacity", "1", "important");
    await Promise.resolve();
    clock.now += MIN_VISIBLE_MS - 1;
    expect(watch.shownFor(MIN_VISIBLE_MS)).toBe(false);
    clock.now += 1;
    expect(watch.shownFor(MIN_VISIBLE_MS)).toBe(true);
  });
});

describe("answerFrameShown", () => {
  it("says shown only for an open frame shown long enough, and the frame the token is bound to", () => {
    const clock = { now: 0 };
    watch = watchShown(frame, () => clock.now);
    expect(answerFrameShown(undefined, 9)).toEqual({ shown: false });
    expect(answerFrameShown(watch, 9)).toEqual({ shown: false });

    clock.now = MIN_VISIBLE_MS;
    expect(answerFrameShown(watch, 9)).toEqual({ shown: true });
    expect(answerFrameShown(watch, 9, () => 9)).toEqual({ shown: true });
    expect(answerFrameShown(watch, 9, () => 10)).toEqual({ shown: false });
  });
});
