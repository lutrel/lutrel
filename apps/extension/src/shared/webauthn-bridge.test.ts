import { describe, expect, it } from "vitest";
import { toBase64Url } from "./base64url";
import { bufferOf, passkeyAlgorithm, toCreateRequest, toGetRequest } from "./webauthn-bridge";

const bytes = (...values: number[]) => new Uint8Array(values);

const PUBLIC_KEY = {
  rp: { id: "example.com", name: "Example" },
  user: { id: bytes(1, 2, 3).buffer, name: "alice", displayName: "Alice" },
  challenge: bytes(9, 9, 9, 9),
  pubKeyCredParams: [
    { type: "public-key", alg: -7 },
    { type: "public-key", alg: -257 },
  ],
  authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
  excludeCredentials: [{ type: "public-key", id: bytes(4, 5) }],
  extensions: { credProps: true },
  timeout: 60_000,
};

describe("toCreateRequest", () => {
  it("reads the page's options with binary values in base64url", () => {
    expect(toCreateRequest(PUBLIC_KEY)).toEqual({
      rpId: "example.com",
      rpName: "Example",
      userId: toBase64Url(bytes(1, 2, 3)),
      userName: "alice",
      userDisplayName: "Alice",
      challenge: toBase64Url(bytes(9, 9, 9, 9)),
      algorithms: [-7, -257],
      residentKey: "required",
      userVerification: "preferred",
      excludeCredentials: [toBase64Url(bytes(4, 5))],
      credProps: true,
    });
  });

  it("reads a view of part of a buffer as only its bytes", () => {
    const buffer = bytes(0, 1, 2, 3, 4).buffer;
    const request = toCreateRequest({ ...PUBLIC_KEY, challenge: new Uint8Array(buffer, 1, 2) });
    expect(request?.challenge).toBe(toBase64Url(bytes(1, 2)));
  });

  it("leaves options the browser would refuse to the browser", () => {
    expect(toCreateRequest(undefined)).toBeUndefined();
    expect(toCreateRequest({ ...PUBLIC_KEY, challenge: "not bytes" })).toBeUndefined();
    expect(toCreateRequest({ ...PUBLIC_KEY, user: { name: "alice" } })).toBeUndefined();
    expect(toCreateRequest({ ...PUBLIC_KEY, rp: {} })).toBeUndefined();
  });

  it("marks a list of algorithms without a usable one, so none fits", () => {
    expect(toCreateRequest({ ...PUBLIC_KEY, pubKeyCredParams: [{ alg: -7 }] })?.algorithms).toEqual(
      [0],
    );
    expect(toCreateRequest({ ...PUBLIC_KEY, pubKeyCredParams: [] })?.algorithms).toEqual([]);
  });

  it("takes requireResidentKey only when true, and no rpId when the page gave none", () => {
    const request = toCreateRequest({
      ...PUBLIC_KEY,
      rp: { name: "Example" },
      authenticatorSelection: { requireResidentKey: true },
    });
    expect(request).toMatchObject({ requireResidentKey: true });
    expect(request).not.toHaveProperty("rpId");
    expect(request).not.toHaveProperty("residentKey");
  });
});

describe("passkeyAlgorithm", () => {
  it("takes ML-DSA-44 whenever the site lists it, ES256 otherwise", () => {
    expect(passkeyAlgorithm([-7, -48, -257])).toBe(-48);
    expect(passkeyAlgorithm([-48])).toBe(-48);
    expect(passkeyAlgorithm([-7, -257])).toBe(-7);
    expect(passkeyAlgorithm([])).toBe(-7);
  });

  it("has none for a site that lists neither", () => {
    expect(passkeyAlgorithm([-8, -257])).toBeUndefined();
    expect(passkeyAlgorithm([0])).toBeUndefined();
  });
});

describe("bufferOf", () => {
  it("gives a fresh ArrayBuffer of the bytes", () => {
    expect(new Uint8Array(bufferOf(toBase64Url(bytes(1, 255))))).toEqual(bytes(1, 255));
  });
});

describe("toGetRequest", () => {
  const GET = {
    rpId: "example.com",
    challenge: bytes(9, 9),
    allowCredentials: [{ type: "public-key", id: bytes(4, 5), transports: ["internal"] }],
    userVerification: "required",
    timeout: 60_000,
  };

  it("reads the page's options with binary values in base64url", () => {
    expect(toGetRequest(GET)).toEqual({
      rpId: "example.com",
      challenge: toBase64Url(bytes(9, 9)),
      allowCredentials: [toBase64Url(bytes(4, 5))],
      userVerification: "required",
    });
    expect(toGetRequest({ challenge: bytes(1) })).toEqual({
      challenge: toBase64Url(bytes(1)),
      allowCredentials: [],
    });
  });

  it("leaves a request without a challenge, or with no usable allowed id, to the browser", () => {
    expect(toGetRequest(undefined)).toBeUndefined();
    expect(toGetRequest({ ...GET, challenge: "x" })).toBeUndefined();
    // Dropping every entry would widen the request to any passkey of the rpId.
    expect(
      toGetRequest({ ...GET, allowCredentials: [{ type: "public-key", id: "x" }] }),
    ).toBeUndefined();
  });
});
