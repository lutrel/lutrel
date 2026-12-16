// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MENU_CLOSE } from "../shared/protocol";
import { type InlineMenu, startInlineMenu } from "./inline-menu";

const MENU_URL = "chrome-extension://ext/menu/index.html";

let menu: InlineMenu;
let report: ReturnType<typeof vi.fn<() => Promise<string | undefined>>>;
let animationFrames: Map<number, FrameRequestCallback>;

beforeEach(() => {
  animationFrames = new Map();
  let nextFrame = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    nextFrame += 1;
    animationFrames.set(nextFrame, callback);
    return nextFrame;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    animationFrames.delete(id);
  });
  document.body.innerHTML = `<form>
    <input name="user"><input name="pass" type="password">
  </form>
  <input name="q" type="search">`;
  report = vi.fn(async () => "tok");
  menu = startInlineMenu(document, { menuUrl: MENU_URL, report });
});

afterEach(() => {
  menu.stop();
  vi.restoreAllMocks();
});

const input = (name: string) => document.querySelector<HTMLInputElement>(`[name=${name}]`)!;
const frames = () => [...document.querySelectorAll("iframe")];
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function nextAnimationFrame() {
  const callbacks = [...animationFrames.values()];
  animationFrames.clear();
  for (const callback of callbacks) callback(0);
}

function rectAt(top: number, left: number): DOMRect {
  return { top, left, bottom: top + 20, right: left + 200, width: 200, height: 20 } as DOMRect;
}

async function focus(name: string) {
  input(name).focus();
  await settle();
}

describe("inline menu", () => {
  it("frames the menu page with the background's token under a focused login field", async () => {
    await focus("pass");

    expect(report).toHaveBeenCalledTimes(1);
    expect(frames().map((frame) => frame.src)).toEqual([`${MENU_URL}#tok`]);
    expect(frames()[0]?.style.getPropertyPriority("position")).toBe("important");
    expect(menu.anchor()).toBe(input("pass"));
  });

  it("puts nothing of the page into the report", async () => {
    await focus("user");
    expect(report.mock.calls[0]).toEqual([]);
  });

  it("opens nothing on other fields, and closes when focus moves there", async () => {
    await focus("q");
    expect(report).not.toHaveBeenCalled();

    await focus("user");
    expect(frames()).toHaveLength(1);
    await focus("q");
    expect(frames()).toHaveLength(0);
    expect(menu.anchor()).toBeUndefined();
  });

  it("moves to the other login field with a new token", async () => {
    await focus("user");
    await focus("pass");
    expect(report).toHaveBeenCalledTimes(2);
    expect(frames()).toHaveLength(1);
    expect(menu.anchor()).toBe(input("pass"));
  });

  it("closes on Escape and opens again on a click into the field", async () => {
    await focus("user");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(frames()).toHaveLength(0);

    input("user").dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
    await settle();
    expect(frames()).toHaveLength(1);
  });

  it("closes on the menu frame's word only", async () => {
    await focus("user");
    const frame = frames()[0]!;

    window.dispatchEvent(new MessageEvent("message", { data: MENU_CLOSE, source: window }));
    expect(frames()).toHaveLength(1);
    window.dispatchEvent(
      new MessageEvent("message", { data: MENU_CLOSE, source: frame.contentWindow }),
    );
    expect(frames()).toHaveLength(0);
  });

  it("closes once the field leaves the page (the next step of a sign-in)", async () => {
    await focus("user");
    document.querySelector("form")!.remove();
    await settle();
    nextAnimationFrame();
    expect(frames()).toHaveLength(0);
  });

  it("frames nothing without a token, or when focus left before it came", async () => {
    report.mockResolvedValueOnce(undefined);
    await focus("user");
    expect(frames()).toHaveLength(0);

    let answer: (token: string) => void = () => undefined;
    report.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    input("pass").focus();
    input("q").focus();
    answer("late");
    await settle();
    expect(frames()).toHaveLength(0);
  });

  it("repositions at most once per animation frame, after scroll, resize and DOM changes", async () => {
    await focus("user");
    const rect = vi.spyOn(input("user"), "getBoundingClientRect").mockReturnValue(rectAt(100, 50));

    window.dispatchEvent(new Event("scroll"));
    window.dispatchEvent(new Event("resize"));
    document.body.append(document.createElement("div"));
    document.body.append(document.createElement("span"));
    await settle();
    expect(rect).not.toHaveBeenCalled();
    expect(animationFrames.size).toBe(1);

    nextAnimationFrame();
    expect(rect).toHaveBeenCalledTimes(1);
    expect(frames()[0]?.style.top).toBe("124px");
    expect(frames()[0]?.style.left).toBe("50px");

    rect.mockReturnValue(rectAt(40, 60));
    window.dispatchEvent(new Event("scroll"));
    nextAnimationFrame();
    expect(rect).toHaveBeenCalledTimes(2);
    expect(frames()[0]?.style.top).toBe("64px");
    expect(frames()[0]?.style.left).toBe("60px");
  });

  it("fits the menu into a small frame: shorter, on the side with more room", async () => {
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(200);
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(320);
    const rect = vi.spyOn(input("user"), "getBoundingClientRect").mockReturnValue(rectAt(9, 8));
    await focus("user");
    const frame = frames()[0]!;
    expect([frame.style.top, frame.style.height]).toEqual(["33px", "167px"]);
    expect(frame.style.width).toBe("312px");

    rect.mockReturnValue(rectAt(150, 8));
    window.dispatchEvent(new Event("scroll"));
    nextAnimationFrame();
    expect([frame.style.top, frame.style.height]).toEqual(["0px", "146px"]);
  });

  it("keeps the full height where it fits, below the field or else above it", async () => {
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(600);
    const rect = vi.spyOn(input("user"), "getBoundingClientRect").mockReturnValue(rectAt(100, 8));
    await focus("user");
    const frame = frames()[0]!;
    expect([frame.style.top, frame.style.height]).toEqual(["124px", "240px"]);

    rect.mockReturnValue(rectAt(500, 8));
    window.dispatchEvent(new Event("scroll"));
    nextAnimationFrame();
    expect([frame.style.top, frame.style.height]).toEqual(["256px", "240px"]);
  });

  it("drops a pending reposition when the menu closes", async () => {
    await focus("user");
    window.dispatchEvent(new Event("scroll"));
    expect(animationFrames.size).toBe(1);
    menu.close();
    expect(animationFrames.size).toBe(0);
  });
});
