// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PasskeyCreateReply } from "../shared/protocol";
import {
  BRIDGE_CONTENT,
  BRIDGE_PAGE,
  type ContentBridgeMessage,
  type PasskeyCreateRequest,
  type PasskeyGetRequest,
} from "../shared/webauthn-bridge";
import { type PasskeyBridge, startPasskeyBridge } from "./passkey-bridge";

const REQUEST: PasskeyCreateRequest = {
  rpName: "Example",
  userId: "AQ",
  userName: "alice",
  userDisplayName: "Alice",
  challenge: "AgICAg",
  algorithms: [-7],
  residentKey: "required",
  excludeCredentials: [],
  credProps: false,
};

let posted: ContentBridgeMessage[];
let reply: PasskeyCreateReply | undefined;
let bridge: PasskeyBridge;
const prompt = { open: vi.fn(), close: vi.fn() };
const create = vi.fn(async (_request: PasskeyCreateRequest) => reply);
const get = vi.fn(async (_request: PasskeyGetRequest) => reply);
const abort = vi.fn();
const GET: PasskeyGetRequest = { challenge: "AgICAg", allowCredentials: ["BAU"] };

beforeEach(() => {
  posted = [];
  reply = { token: "tok" };
  vi.spyOn(window, "postMessage").mockImplementation((message: unknown) => {
    posted.push(message as ContentBridgeMessage);
  });
  bridge = startPasskeyBridge(window, { create, get, abort, prompt });
});

afterEach(() => {
  bridge.stop();
  vi.restoreAllMocks();
  prompt.open.mockClear();
  prompt.close.mockClear();
  create.mockClear();
  get.mockClear();
  abort.mockClear();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function fromPage(data: unknown, source: MessageEventSource | null = window) {
  window.dispatchEvent(new MessageEvent("message", { data, source }));
  await settle();
}

const results = () => posted.filter((message) => "result" in message);

describe("passkey bridge", () => {
  it("takes the page's request, asks the background and frames the prompt with its token", async () => {
    await fromPage({ bridge: BRIDGE_PAGE, id: "r1", create: REQUEST });

    expect(posted[0]).toEqual({ bridge: BRIDGE_CONTENT, id: "r1", ack: true });
    expect(create).toHaveBeenCalledWith(REQUEST);
    expect(prompt.open).toHaveBeenCalledWith("tok");
    expect(results()).toEqual([]);
  });

  it("sends the page to the browser's create when the background says so", async () => {
    reply = { native: true };
    await fromPage({ bridge: BRIDGE_PAGE, id: "r1", create: REQUEST });

    expect(results()).toEqual([{ bridge: BRIDGE_CONTENT, id: "r1", result: { native: true } }]);
    expect(prompt.open).not.toHaveBeenCalled();
  });

  it("checks the request itself: a malformed one never reaches the background", async () => {
    await fromPage({ bridge: BRIDGE_PAGE, id: "r1", create: { ...REQUEST, userId: "" } });
    await fromPage({ bridge: BRIDGE_PAGE, id: "r2", create: { ...REQUEST, extra: 1 } });

    expect(create).not.toHaveBeenCalled();
    expect(results().map((message) => message.id)).toEqual(["r1", "r2"]);
  });

  it("ignores another window's messages and the wrapper's resends", async () => {
    await fromPage({ bridge: BRIDGE_PAGE, id: "r1", create: REQUEST }, null);
    expect(create).not.toHaveBeenCalled();

    await fromPage({ bridge: BRIDGE_PAGE, id: "r1", create: REQUEST });
    await fromPage({ bridge: BRIDGE_PAGE, id: "r1", create: REQUEST });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("hands the page the background's end of its request, by the token only", async () => {
    await fromPage({ bridge: BRIDGE_PAGE, id: "r1", create: REQUEST });

    expect(bridge.deliver("other", { native: true })).toBe(false);
    expect(bridge.deliver("tok", { error: "NotAllowedError" })).toBe(true);
    expect(prompt.close).toHaveBeenCalled();
    expect(results()).toEqual([
      { bridge: BRIDGE_CONTENT, id: "r1", result: { error: "NotAllowedError" } },
    ]);
    expect(bridge.deliver("tok", { native: true })).toBe(false);
  });

  it("closes the prompt and tells the background on the page's abort", async () => {
    await fromPage({ bridge: BRIDGE_PAGE, id: "r1", create: REQUEST });
    await fromPage({ bridge: BRIDGE_PAGE, id: "r1", abort: true });

    expect(prompt.close).toHaveBeenCalled();
    expect(abort).toHaveBeenCalled();
    expect(bridge.deliver("tok", { native: true })).toBe(false);
  });

  it("cancels the page's call when the prompt closed itself", async () => {
    await fromPage({ bridge: BRIDGE_PAGE, id: "r1", create: REQUEST });
    bridge.closed();

    expect(results()).toEqual([
      { bridge: BRIDGE_CONTENT, id: "r1", result: { error: "NotAllowedError" } },
    ]);
    expect(abort).toHaveBeenCalled();
  });

  it("cancels an open request when the page starts another", async () => {
    await fromPage({ bridge: BRIDGE_PAGE, id: "r1", create: REQUEST });
    reply = { token: "tok2" };
    await fromPage({ bridge: BRIDGE_PAGE, id: "r2", create: REQUEST });

    expect(results()).toEqual([
      { bridge: BRIDGE_CONTENT, id: "r1", result: { error: "NotAllowedError" } },
    ]);
    expect(prompt.open).toHaveBeenLastCalledWith("tok2");
  });
});

describe("passkey bridge, sign-in", () => {
  it("relays a checked get and frames the prompt; a malformed one goes to the browser", async () => {
    await fromPage({ bridge: BRIDGE_PAGE, id: "g1", get: GET });
    expect(get).toHaveBeenCalledWith(GET);
    expect(create).not.toHaveBeenCalled();
    expect(prompt.open).toHaveBeenCalledWith("tok");

    await fromPage({ bridge: BRIDGE_PAGE, id: "g2", get: { ...GET, allowCredentials: [""] } });
    expect(get).toHaveBeenCalledTimes(1);
    expect(results()).toEqual([
      { bridge: BRIDGE_CONTENT, id: "g1", result: { error: "NotAllowedError" } },
      { bridge: BRIDGE_CONTENT, id: "g2", result: { native: true } },
    ]);
  });

  it("hands the page the assertion by the token", async () => {
    await fromPage({ bridge: BRIDGE_PAGE, id: "g1", get: GET });
    const assertion = {
      credentialId: "BAU",
      clientDataJSON: "e30",
      authenticatorData: "AAAA",
      signature: "MEQ",
    };
    expect(bridge.deliver("tok", { assertion })).toBe(true);
    expect(results()).toEqual([{ bridge: BRIDGE_CONTENT, id: "g1", result: { assertion } }]);
  });
});
