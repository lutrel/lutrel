import { describe, expect, it, vi } from "vitest";
import { generateAuthHeaders } from "../src/util/headers";
import { requestHeaders } from "../src/util/request-headers";

vi.mock("../src/util/headers", () => ({
  generateAuthHeaders: vi.fn(async () => ({ "x-session-id": "session" })),
}));

const op = (path: string) => ({ path }) as Parameters<typeof requestHeaders>[0];

describe("requestHeaders", () => {
  it.each(["clientError.send", "clientError.report"])("sends no session with %s", async (path) => {
    expect(await requestHeaders(op(path), "Firefox on macOS")).toEqual({});
    expect(generateAuthHeaders).not.toHaveBeenCalled();
  });

  it.each(["login.finishLogin", "login.finishDeviceLogin"])(
    "names the device with %s",
    async (path) => {
      expect(await requestHeaders(op(path), "Firefox on macOS")).toEqual({
        "x-session-id": "session",
        "x-device-name": "Firefox%20on%20macOS",
      });
    },
  );

  it("waits for a name that is still being looked up", async () => {
    expect(
      await requestHeaders(op("login.finishDeviceLogin"), Promise.resolve("Mac (Lutrel Desktop)")),
    ).toEqual({
      "x-session-id": "session",
      "x-device-name": "Mac%20(Lutrel%20Desktop)",
    });
  });

  it("names the device with nothing else", async () => {
    expect(await requestHeaders(op("session.list"), "Firefox on macOS")).toEqual({
      "x-session-id": "session",
    });
  });

  it("signs every other call", async () => {
    expect(await requestHeaders(op("record.push"))).toEqual({ "x-session-id": "session" });
  });
});
