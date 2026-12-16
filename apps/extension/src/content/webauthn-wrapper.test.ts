// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BRIDGE_CONTENT,
  BRIDGE_PAGE,
  type PageBridgeMessage,
  type PasskeyCredential,
} from "../shared/webauthn-bridge";
import { ACK_WAIT_MS, installWebAuthnWrapper } from "./webauthn-wrapper";

class FakeCredentialsContainer {}
class FakePublicKeyCredential {}
class FakeAttestationResponse {}
class FakeAssertionResponse {}

const CREDENTIAL: PasskeyCredential = {
  credentialId: "AQID",
  clientDataJSON: "e30",
  attestationObject: "oA",
  authenticatorData: "AAAA",
  publicKey: "BAUG",
  algorithm: -7,
  transports: ["internal"],
};

const OPTIONS = {
  publicKey: {
    rp: { name: "Example" },
    user: { id: new Uint8Array([1]), name: "alice", displayName: "Alice" },
    challenge: new Uint8Array([2, 2, 2, 2]),
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    authenticatorSelection: { residentKey: "required" },
    extensions: { credProps: true },
  },
} as unknown as CredentialCreationOptions;

let native: ReturnType<typeof vi.fn>;
let nativeGet: ReturnType<typeof vi.fn>;
let posted: PageBridgeMessage[];
let credentials: CredentialsContainer;
type Globals = Record<string, unknown>;

beforeEach(() => {
  vi.useFakeTimers();
  native = vi.fn(async () => "native credential");
  nativeGet = vi.fn(async () => "native assertion");
  Object.defineProperty(FakeCredentialsContainer.prototype, "get", {
    value: nativeGet,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  posted = [];
  Object.defineProperty(FakeCredentialsContainer.prototype, "create", {
    value: native,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  Object.assign(window as unknown as Globals, {
    CredentialsContainer: FakeCredentialsContainer,
    PublicKeyCredential: FakePublicKeyCredential,
    AuthenticatorAttestationResponse: FakeAttestationResponse,
    AuthenticatorAssertionResponse: FakeAssertionResponse,
  });
  credentials = new FakeCredentialsContainer() as CredentialsContainer;
  vi.spyOn(window, "postMessage").mockImplementation((message: unknown) => {
    posted.push(message as PageBridgeMessage);
  });
  installWebAuthnWrapper(window);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The content script's answer, as the page's window receives it. */
function answer(data: unknown) {
  window.dispatchEvent(new MessageEvent("message", { data, source: window }));
}

const lastId = () => posted.at(-1)?.id ?? "";

describe("WebAuthn wrapper", () => {
  it("keeps the browser's property descriptor, name and length", () => {
    const descriptor = Object.getOwnPropertyDescriptor(
      FakeCredentialsContainer.prototype,
      "create",
    );
    expect(descriptor).toMatchObject({ writable: true, enumerable: true, configurable: true });
    expect(descriptor?.value).not.toBe(native);
    expect(descriptor?.value.name).toBe(native.name);
    expect(descriptor?.value.length).toBe(native.length);
  });

  it("leaves a request without publicKey options to the browser", async () => {
    expect(await credentials.create({ password: {} } as CredentialCreationOptions)).toBe(
      "native credential",
    );
    expect(posted).toEqual([]);
  });

  it("relays a publicKey request and resolves with the provider's credential", async () => {
    const pending = credentials.create(OPTIONS);
    expect(posted[0]).toMatchObject({
      bridge: BRIDGE_PAGE,
      create: { rpName: "Example", userName: "alice", algorithms: [-7] },
    });
    answer({ bridge: BRIDGE_CONTENT, id: lastId(), ack: true });
    answer({ bridge: BRIDGE_CONTENT, id: lastId(), result: { credential: CREDENTIAL } });

    const credential = (await pending) as PublicKeyCredential;
    expect(credential).toBeInstanceOf(FakePublicKeyCredential);
    expect(credential.id).toBe("AQID");
    expect(new Uint8Array(credential.rawId)).toEqual(new Uint8Array([1, 2, 3]));
    const response = credential.response as AuthenticatorAttestationResponse;
    expect(response).toBeInstanceOf(FakeAttestationResponse);
    expect(response.getPublicKeyAlgorithm()).toBe(-7);
    expect(response.getTransports()).toEqual(["internal"]);
    expect(credential.getClientExtensionResults()).toEqual({ credProps: { rk: true } });
    expect(credential.toJSON()).toMatchObject({ id: "AQID", rawId: "AQID", type: "public-key" });
    expect(native).not.toHaveBeenCalled();
  });

  it("calls the browser's create with the page's own options when told to", async () => {
    const pending = credentials.create(OPTIONS);
    answer({ bridge: BRIDGE_CONTENT, id: lastId(), result: { native: true } });

    expect(await pending).toBe("native credential");
    expect(native).toHaveBeenCalledWith(OPTIONS);
  });

  it("rejects as WebAuthn does for an excluded credential", async () => {
    const pending = credentials.create(OPTIONS);
    answer({ bridge: BRIDGE_CONTENT, id: lastId(), result: { error: "InvalidStateError" } });

    await expect(pending).rejects.toMatchObject({ name: "InvalidStateError" });
  });

  it("ignores answers of another window or another request", async () => {
    const pending = credentials.create(OPTIONS);
    const id = lastId();
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { bridge: BRIDGE_CONTENT, id, result: { native: true } },
      }),
    );
    answer({ bridge: BRIDGE_CONTENT, id: "other", result: { native: true } });
    answer({ bridge: BRIDGE_CONTENT, id, result: { error: "NotAllowedError" } });

    await expect(pending).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(native).not.toHaveBeenCalled();
  });

  it("falls back to the browser when no content script takes the request, and drops it", async () => {
    const pending = credentials.create(OPTIONS);
    await vi.advanceTimersByTimeAsync(ACK_WAIT_MS + 200);

    expect(await pending).toBe("native credential");
    expect(posted.at(-1)).toEqual({ bridge: BRIDGE_PAGE, id: posted[0]?.id, abort: true });
  });

  it("waits for the user once the content script took the request", async () => {
    const pending = credentials.create(OPTIONS);
    answer({ bridge: BRIDGE_CONTENT, id: lastId(), ack: true });
    await vi.advanceTimersByTimeAsync(ACK_WAIT_MS * 5);
    expect(native).not.toHaveBeenCalled();

    answer({ bridge: BRIDGE_CONTENT, id: lastId(), result: { credential: CREDENTIAL } });
    expect(await pending).toBeInstanceOf(FakePublicKeyCredential);
  });

  it("ends on the page's abort signal and its timeout, telling the content script", async () => {
    const controller = new AbortController();
    const aborted = credentials.create({ ...OPTIONS, signal: controller.signal });
    answer({ bridge: BRIDGE_CONTENT, id: lastId(), ack: true });
    const reason = new DOMException("stop", "AbortError");
    controller.abort(reason);
    await expect(aborted).rejects.toBe(reason);
    expect(posted.at(-1)).toMatchObject({ abort: true });

    const timedOut = credentials.create({
      publicKey: { ...OPTIONS.publicKey, timeout: 30_000 },
    } as CredentialCreationOptions);
    answer({ bridge: BRIDGE_CONTENT, id: lastId(), ack: true });
    const check = expect(timedOut).rejects.toMatchObject({ name: "NotAllowedError" });
    await vi.advanceTimersByTimeAsync(30_000);
    await check;
    expect(posted.at(-1)).toMatchObject({ abort: true });
  });

  it("leaves malformed options to the browser, which fails them", async () => {
    const options = { publicKey: { ...OPTIONS.publicKey, challenge: "x" } };
    expect(await credentials.create(options as unknown as CredentialCreationOptions)).toBe(
      "native credential",
    );
    expect(posted).toEqual([]);
  });
});

describe("WebAuthn wrapper, get", () => {
  const GET_OPTIONS = {
    publicKey: {
      challenge: new Uint8Array([2, 2, 2, 2]),
      allowCredentials: [{ type: "public-key", id: new Uint8Array([1, 2, 3]) }],
    },
  } as unknown as CredentialRequestOptions;
  const ASSERTION = {
    credentialId: "AQID",
    clientDataJSON: "e30",
    authenticatorData: "AAAA",
    signature: "MEQ",
    userHandle: "AQ",
  };

  it("relays a publicKey get and resolves with the provider's assertion", async () => {
    const pending = credentials.get(GET_OPTIONS);
    expect(posted[0]).toMatchObject({
      bridge: BRIDGE_PAGE,
      get: { challenge: "AgICAg", allowCredentials: ["AQID"] },
    });
    answer({ bridge: BRIDGE_CONTENT, id: lastId(), result: { assertion: ASSERTION } });

    const credential = (await pending) as PublicKeyCredential;
    expect(credential).toBeInstanceOf(FakePublicKeyCredential);
    expect(credential.id).toBe("AQID");
    const response = credential.response as AuthenticatorAssertionResponse;
    expect(response).toBeInstanceOf(FakeAssertionResponse);
    expect(new Uint8Array(response.signature)).toEqual(new Uint8Array([0x30, 0x44]));
    expect(new Uint8Array(response.userHandle ?? new ArrayBuffer(0))).toEqual(new Uint8Array([1]));
    expect(credential.getClientExtensionResults()).toEqual({});
    expect(credential.toJSON()).toMatchObject({ response: { signature: "MEQ", userHandle: "AQ" } });
    expect(nativeGet).not.toHaveBeenCalled();
  });

  it("keeps the browser's get descriptor, name and length", () => {
    const descriptor = Object.getOwnPropertyDescriptor(FakeCredentialsContainer.prototype, "get");
    expect(descriptor?.value).not.toBe(nativeGet);
    expect(descriptor?.value.name).toBe(nativeGet.name);
    expect(descriptor?.value.length).toBe(nativeGet.length);
  });

  it("calls the browser's get with the page's options when told to (no match, Use browser passkey)", async () => {
    const pending = credentials.get(GET_OPTIONS);
    answer({ bridge: BRIDGE_CONTENT, id: lastId(), result: { native: true } });
    expect(await pending).toBe("native assertion");
    expect(nativeGet).toHaveBeenCalledWith(GET_OPTIONS);
  });

  it("leaves conditional and silent mediation, other credential types and malformed options to the browser", async () => {
    for (const options of [
      { ...GET_OPTIONS, mediation: "conditional" },
      { ...GET_OPTIONS, mediation: "silent" },
      { ...GET_OPTIONS, password: true },
      { password: true },
      { publicKey: { challenge: "x" } },
    ])
      expect(await credentials.get(options as unknown as CredentialRequestOptions)).toBe(
        "native assertion",
      );
    expect(posted).toEqual([]);
  });

  it("rejects with NotAllowedError on a cancel, and on a credential answer meant for a create", async () => {
    const cancelled = credentials.get(GET_OPTIONS);
    answer({ bridge: BRIDGE_CONTENT, id: lastId(), result: { error: "NotAllowedError" } });
    await expect(cancelled).rejects.toMatchObject({ name: "NotAllowedError" });

    const mixed = credentials.get(GET_OPTIONS);
    answer({ bridge: BRIDGE_CONTENT, id: lastId(), result: { credential: CREDENTIAL } });
    await expect(mixed).rejects.toMatchObject({ name: "NotAllowedError" });
  });
});
