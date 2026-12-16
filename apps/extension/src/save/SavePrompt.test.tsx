// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MIN_VISIBLE_MS,
  SAVE_PROMPT_CLOSE,
  type SaveReply,
  type SaveRequest,
} from "../shared/protocol";
import type { VisibilityDeps } from "../shared/visible-click";
import { SavePrompt } from "./SavePrompt";

const SAVE: SaveReply = {
  state: "open",
  offer: { kind: "save", host: "mail.example.com", username: "me" },
};
const UPDATE: SaveReply = {
  state: "open",
  offer: {
    kind: "update",
    recordId: "mail",
    title: "Mail",
    host: "mail.example.com",
    username: "me",
  },
};

const CHOOSE: SaveReply = {
  state: "open",
  offer: {
    kind: "choose",
    logins: [
      { recordId: "alt", title: "Alt mail", username: "you" },
      { recordId: "mail", title: "Mail", username: "me" },
    ],
    host: "mail.example.com",
    username: "",
  },
};

let requests: SaveRequest[];
let offered: SaveReply;
let saved: SaveReply;
let root: Root;
let container: HTMLElement;
let realClick: boolean;
let clock: { now: number };
let reportVisible: ((visible: boolean) => void) | undefined;
let observes: boolean;
const visibility: VisibilityDeps = {
  now: () => clock.now,
  observe: (_target, onChange) => {
    if (!observes) return undefined;
    reportVisible = onChange;
    return () => {
      reportVisible = undefined;
    };
  },
};

const send = vi.fn(async (request: SaveRequest) => {
  requests.push(request);
  if (request.type === "offer") return offered;
  if (request.type === "save") return saved;
  return { state: "gone" } as const;
});

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  requests = [];
  offered = SAVE;
  saved = { state: "saved" };
  realClick = true;
  clock = { now: 0 };
  reportVisible = undefined;
  observes = false;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function settle() {
  for (let i = 0; i < 5; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

async function render(token = "tok") {
  act(() =>
    root.render(
      <SavePrompt
        token={token}
        send={send}
        isRealClick={() => realClick}
        visibility={visibility}
      />,
    ),
  );
  await settle();
}

function button(name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((el) => el.textContent === name);
  if (!found) throw new Error(`No button "${name}"`);
  return found;
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

/** `after`: how long the prompt was on screen; by default long enough to count. */
async function click(target: HTMLElement, after = MIN_VISIBLE_MS) {
  clock.now += after;
  await act(async () => target.click());
  await settle();
}

describe("save prompt", () => {
  it("asks to save a new login for the page's host and saves it on a click", async () => {
    await render();
    expect(container.textContent).toContain("Save the login for mail.example.com as me?");

    await click(button("Save"));

    expect(requests).toEqual([
      { type: "offer", token: "tok" },
      { type: "save", token: "tok" },
    ]);
    expect(container.textContent).toContain("Saved.");
  });

  it("asks to update the matching login and names it on the save", async () => {
    offered = UPDATE;
    await render();
    expect(container.textContent).toContain("Update the password of Mail as me?");

    await click(button("Update"));
    expect(requests.at(-1)).toEqual({ type: "save", token: "tok", recordId: "mail" });
  });

  it("asks which login to update when several match, and saves only once one is picked", async () => {
    offered = CHOOSE;
    await render();
    expect(container.textContent).toContain(
      "Update the password of which login for mail.example.com?",
    );
    const select = container.querySelector("select")!;
    expect([...select.options].map((option) => option.textContent)).toEqual([
      "Choose a login",
      "Alt mail (you)",
      "Mail (me)",
    ]);
    expect(button("Update").disabled).toBe(true);

    await choose(select, "mail");
    await click(button("Update"));
    expect(requests.at(-1)).toEqual({ type: "save", token: "tok", recordId: "mail" });
  });

  it("drops the picked login when a new offer replaces the choice", async () => {
    offered = CHOOSE;
    await render();
    await choose(container.querySelector("select")!, "mail");
    expect(button("Update").disabled).toBe(false);

    await render("tok2");
    expect(requests.at(-1)).toEqual({ type: "offer", token: "tok2" });
    expect(container.querySelector("select")!.value).toBe("");
    expect(button("Update").disabled).toBe(true);
  });

  it("ignores a click the page made up", async () => {
    await render();
    realClick = false;
    await click(button("Save"));
    expect(requests).toEqual([{ type: "offer", token: "tok" }]);
  });

  it("saves nothing on a click before the offer was on screen for the minimum time", async () => {
    await render();
    await click(button("Save"), MIN_VISIBLE_MS - 1);
    expect(requests).toEqual([{ type: "offer", token: "tok" }]);
    await click(button("Save"), 1);
    expect(requests.at(-1)).toEqual({ type: "save", token: "tok" });
  });

  it("where the browser tracks visibility, saves only once seen unobscured for the minimum time", async () => {
    observes = true;
    await render();
    await click(button("Save"));
    expect(requests).toEqual([{ type: "offer", token: "tok" }]);

    act(() => reportVisible?.(true));
    await click(button("Save"), MIN_VISIBLE_MS - 1);
    act(() => reportVisible?.(false));
    act(() => reportVisible?.(true));
    await click(button("Save"), MIN_VISIBLE_MS - 1);
    expect(requests).toEqual([{ type: "offer", token: "tok" }]);

    await click(button("Save"), 1);
    expect(requests.at(-1)).toEqual({ type: "save", token: "tok" });
  });

  it("keeps the offer and says so when the page covered or hid the prompt", async () => {
    saved = { state: "hidden" };
    await render();
    await click(button("Save"));
    expect(container.querySelector("[role=alert]")?.textContent).toContain("covered or hidden");
    expect(button("Save")).toBeTruthy();
  });

  it("lets the login go and closes", async () => {
    const post = vi.spyOn(window.parent, "postMessage");
    await render();
    await click(button("Not now"));
    expect(requests.at(-1)).toEqual({ type: "dismiss", token: "tok" });
    expect(post).toHaveBeenCalledWith(SAVE_PROMPT_CLOSE, "*");
  });

  it("closes when nothing waits for its token", async () => {
    const post = vi.spyOn(window.parent, "postMessage");
    offered = { state: "gone" };
    await render();
    expect(post).toHaveBeenCalledWith(SAVE_PROMPT_CLOSE, "*");
  });

  it("says when the save failed or the vault locked", async () => {
    saved = { state: "failed" };
    await render();
    await click(button("Save"));
    expect(container.querySelector("[role=alert]")?.textContent).toContain("Couldn't save");

    saved = { state: "locked" };
    act(() => root.unmount());
    root = createRoot(container);
    await render();
    await click(button("Save"));
    expect(container.querySelector("[role=alert]")?.textContent).toContain("Unlock it");
  });
});
