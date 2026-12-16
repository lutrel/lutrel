// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { clearClipboard } from "./clipboard";

describe("clearClipboard", () => {
  it("writes empty text through a copy command, then lets the next copy through", () => {
    const data = new Map<string, string>([["text/plain", "s3cret"]]);
    const execCommand = vi.fn((command: string) => {
      const event = new Event("copy", { cancelable: true }) as ClipboardEvent;
      Object.defineProperty(event, "clipboardData", {
        value: { setData: (type: string, value: string) => data.set(type, value) },
      });
      document.dispatchEvent(event);
      return command === "copy" && event.defaultPrevented;
    });
    Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });

    expect(clearClipboard(document)).toBe(true);
    expect(data.get("text/plain")).toBe("");

    data.set("text/plain", "newer");
    document.dispatchEvent(new Event("copy"));
    expect(data.get("text/plain")).toBe("newer");
  });
});
