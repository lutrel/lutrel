import { describe, expect, it } from "vitest";
import type { PasskeyCreateRequest } from "../shared/webauthn-bridge";
import type { LoginFrame } from "./frames";
import {
  passkeyGetRpId,
  passkeyRequestRpId,
  passkeyRpId,
  servesPasskeyRequest,
} from "./passkey-request";

const REQUEST: PasskeyCreateRequest = {
  rpName: "Example",
  userId: "dXNlcg",
  userName: "alice",
  userDisplayName: "Alice",
  challenge: "Y2hhbGxlbmdl",
  algorithms: [-7],
  residentKey: "required",
  excludeCredentials: [],
  credProps: false,
};

const frame = (origin: string, crossOrigin = false): LoginFrame => ({
  tabId: 1,
  frameId: crossOrigin ? 3 : 0,
  url: `${origin}/signup`,
  origin,
  crossOrigin,
});

describe("passkeyRpId", () => {
  it("takes the frame's host without an rpId, and the rpId when it is the host", () => {
    expect(passkeyRpId(REQUEST, "https://login.example.com")).toBe("login.example.com");
    expect(
      passkeyRpId({ ...REQUEST, rpId: "Login.Example.com" }, "https://login.example.com"),
    ).toBe("login.example.com");
  });

  it("takes a domain above the host", () => {
    expect(passkeyRpId({ ...REQUEST, rpId: "example.com" }, "https://login.example.com")).toBe(
      "example.com",
    );
  });

  it("refuses another site, a lookalike, a host below and a single label", () => {
    const at = (rpId: string) => passkeyRpId({ ...REQUEST, rpId }, "https://login.example.com");
    expect(at("other.com")).toBeUndefined();
    expect(at("ample.com")).toBeUndefined();
    expect(at("a.login.example.com")).toBeUndefined();
    expect(at("com")).toBeUndefined();
  });

  it("refuses an http page other than localhost, and an IP address", () => {
    expect(passkeyRpId(REQUEST, "http://example.com")).toBeUndefined();
    expect(passkeyRpId(REQUEST, "https://192.168.1.2")).toBeUndefined();
    expect(passkeyRpId(REQUEST, "https://[::1]")).toBeUndefined();
    expect(passkeyRpId(REQUEST, "http://localhost:4319")).toBe("localhost");
  });
});

describe("servesPasskeyRequest", () => {
  it("serves a discoverable ES256 request, and WebAuthn's default algorithms", () => {
    expect(servesPasskeyRequest(REQUEST)).toBe(true);
    expect(servesPasskeyRequest({ ...REQUEST, algorithms: [] })).toBe(true);
    expect(servesPasskeyRequest({ ...REQUEST, residentKey: "preferred" })).toBe(true);
    const { residentKey: _, ...legacy } = REQUEST;
    expect(servesPasskeyRequest({ ...legacy, requireResidentKey: true })).toBe(true);
  });

  it("serves a site that lists ML-DSA-44, with ES256 or alone", () => {
    expect(servesPasskeyRequest({ ...REQUEST, algorithms: [-48, -7] })).toBe(true);
    expect(servesPasskeyRequest({ ...REQUEST, algorithms: [-48] })).toBe(true);
  });

  it("leaves algorithms without ES256 or ML-DSA-44 to the browser", () => {
    expect(servesPasskeyRequest({ ...REQUEST, algorithms: [-8, -257] })).toBe(false);
    expect(servesPasskeyRequest({ ...REQUEST, algorithms: [-49] })).toBe(false);
    expect(servesPasskeyRequest({ ...REQUEST, algorithms: [0] })).toBe(false);
  });

  it("leaves a non-discoverable request to the browser", () => {
    const { residentKey: _, ...unset } = REQUEST;
    expect(servesPasskeyRequest(unset)).toBe(false);
    expect(servesPasskeyRequest({ ...REQUEST, residentKey: "discouraged" })).toBe(false);
    expect(
      servesPasskeyRequest({ ...REQUEST, residentKey: "discouraged", requireResidentKey: true }),
    ).toBe(false);
  });

  it("leaves a request for a security key to the browser", () => {
    expect(servesPasskeyRequest({ ...REQUEST, attachment: "cross-platform" })).toBe(false);
    expect(servesPasskeyRequest({ ...REQUEST, attachment: "platform" })).toBe(true);
  });
});

describe("passkeyRequestRpId", () => {
  it("serves a frame of the top page's origin, never a cross-origin frame", () => {
    expect(passkeyRequestRpId(REQUEST, frame("https://example.com"))).toBe("example.com");
    expect(passkeyRequestRpId(REQUEST, frame("https://example.com", true))).toBeUndefined();
  });

  it("leaves a request it can't serve to the browser", () => {
    expect(
      passkeyRequestRpId({ ...REQUEST, algorithms: [-257] }, frame("https://example.com")),
    ).toBeUndefined();
  });
});

describe("passkeyGetRpId", () => {
  const GET = { challenge: "Y2hhbGxlbmdl", allowCredentials: [] };

  it("signs for the frame's host or a domain above it", () => {
    expect(passkeyGetRpId(GET, frame("https://login.example.com"))).toBe("login.example.com");
    expect(
      passkeyGetRpId({ ...GET, rpId: "example.com" }, frame("https://login.example.com")),
    ).toBe("example.com");
  });

  it("refuses an rpId the page may not use, and a cross-origin frame", () => {
    const at = (rpId: string) =>
      passkeyGetRpId({ ...GET, rpId }, frame("https://login.example.com"));
    expect(at("other.com")).toBeUndefined();
    expect(at("a.login.example.com")).toBeUndefined();
    expect(at("com")).toBeUndefined();
    expect(passkeyGetRpId(GET, frame("https://login.example.com", true))).toBeUndefined();
    expect(passkeyGetRpId(GET, frame("http://example.com"))).toBeUndefined();
  });
});
