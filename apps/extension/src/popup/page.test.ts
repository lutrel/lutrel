import { describe, expect, it } from "vitest";
import { pageOf } from "./page";

describe("pageOf", () => {
  it("reads an http(s) page's origin, host and host permission", () => {
    expect(pageOf(7, "https://login.example.com:8443/a?b#c")).toEqual({
      tabId: 7,
      url: "https://login.example.com:8443/a?b#c",
      origin: "https://login.example.com:8443",
      host: "login.example.com",
      pattern: "https://login.example.com/*",
    });
    expect(pageOf(1, "http://localhost:5173/")?.pattern).toBe("http://localhost/*");
  });

  it("has no page to fill for browser pages, files or an unreadable URL", () => {
    expect(pageOf(1, "chrome://extensions/")).toBeNull();
    expect(pageOf(1, "about:newtab")).toBeNull();
    expect(pageOf(1, "file:///etc/hosts")).toBeNull();
    expect(pageOf(1, undefined)).toBeNull();
  });
});
