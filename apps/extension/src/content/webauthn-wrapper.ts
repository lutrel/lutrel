import {
  BRIDGE_CONTENT,
  BRIDGE_PAGE,
  bufferOf,
  type ContentBridgeMessage,
  type PageBridgeMessage,
  type PasskeyAssertion,
  type PasskeyCreateRequest,
  type PasskeyCredential,
  type PasskeyGetRequest,
  type PasskeyResult,
  toCreateRequest,
  toGetRequest,
} from "../shared/webauthn-bridge";

/**
 * How long `create` waits for the content script to take the request: it starts at
 * `document_idle`, this wrapper at `document_start`. Unanswered, the browser's own `create` runs.
 */
export const ACK_WAIT_MS = 2_000;
const RESEND_MS = 100;

/** WebAuthn's own bounds for a request's `timeout`, as Chrome clamps it. */
const DEFAULT_TIMEOUT_MS = 300_000;
const MIN_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 600_000;

const NOT_ALLOWED = "The operation either timed out or was not allowed.";
const ERROR_TEXT = {
  NotAllowedError: NOT_ALLOWED,
  InvalidStateError: "The authenticator already holds one of the excluded credentials.",
} as const;

type PageWindow = Window & typeof globalThis;
type Call<O> = (options?: O) => Promise<Credential | null>;

/** Credential types a `get` can ask for beside `publicKey`: the browser's picker offers them together. */
const OTHER_GET_TYPES = ["password", "federated", "identity", "otp", "digital"];

function isContentMessage(data: unknown, id: string): data is ContentBridgeMessage {
  if (typeof data !== "object" || data === null) return false;
  const message = data as Partial<Record<string, unknown>>;
  return (
    message.bridge === BRIDGE_CONTENT &&
    message.id === id &&
    (message.ack === true || (typeof message.result === "object" && message.result !== null))
  );
}

function timeoutOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(value, MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
}

function define(target: object, values: Record<string, unknown>) {
  for (const [key, value] of Object.entries(values))
    Object.defineProperty(target, key, { value, enumerable: true });
}

/**
 * An object of the page's own `PublicKeyCredential` prototype (so `instanceof` holds) whose
 * fields are its own properties, as a page expects the browser's.
 */
function credentialObject(
  win: PageWindow,
  id: string,
  response: object,
  extensions: () => object,
  jsonResponse: () => object,
): PublicKeyCredential {
  const result: PublicKeyCredential = Object.create(
    win.PublicKeyCredential?.prototype ?? Object.prototype,
  );
  define(result, {
    id,
    rawId: bufferOf(id),
    type: "public-key",
    authenticatorAttachment: "platform",
    response,
    getClientExtensionResults: extensions,
    toJSON: () => ({
      id,
      rawId: id,
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: extensions(),
      response: jsonResponse(),
    }),
  });
  return result;
}

/** The provider's new credential as a page expects it from `create`. */
export function publicKeyCredential(
  win: PageWindow,
  credential: PasskeyCredential,
  request: PasskeyCreateRequest,
): PublicKeyCredential {
  const { credentialId: id, algorithm } = credential;
  const transports = () => [...credential.transports];
  const extensions = () => (request.credProps ? { credProps: { rk: true } } : {});
  const response: object = Object.create(
    win.AuthenticatorAttestationResponse?.prototype ?? Object.prototype,
  );
  define(response, {
    clientDataJSON: bufferOf(credential.clientDataJSON),
    attestationObject: bufferOf(credential.attestationObject),
    getTransports: transports,
    getAuthenticatorData: () => bufferOf(credential.authenticatorData),
    getPublicKey: () => bufferOf(credential.publicKey),
    getPublicKeyAlgorithm: () => algorithm,
  });
  return credentialObject(win, id, response, extensions, () => ({
    clientDataJSON: credential.clientDataJSON,
    attestationObject: credential.attestationObject,
    authenticatorData: credential.authenticatorData,
    publicKey: credential.publicKey,
    publicKeyAlgorithm: algorithm,
    transports: transports(),
  }));
}

/** The provider's assertion as a page expects it from `get`. */
export function publicKeyAssertion(
  win: PageWindow,
  assertion: PasskeyAssertion,
): PublicKeyCredential {
  const { credentialId, userHandle } = assertion;
  const response: object = Object.create(
    win.AuthenticatorAssertionResponse?.prototype ?? Object.prototype,
  );
  define(response, {
    clientDataJSON: bufferOf(assertion.clientDataJSON),
    authenticatorData: bufferOf(assertion.authenticatorData),
    signature: bufferOf(assertion.signature),
    userHandle: userHandle === undefined ? null : bufferOf(userHandle),
  });
  return credentialObject(
    win,
    credentialId,
    response,
    () => ({}),
    () => ({
      clientDataJSON: assertion.clientDataJSON,
      authenticatorData: assertion.authenticatorData,
      signature: assertion.signature,
      ...(userHandle !== undefined && { userHandle }),
    }),
  );
}

/** What the wrapper relays: a `create` or a `get`, and how its answer becomes the page's credential. */
type Relayed = { create: PasskeyCreateRequest } | { get: PasskeyGetRequest };

function credentialOf(
  win: PageWindow,
  relayed: Relayed,
  result: PasskeyResult,
): PublicKeyCredential | undefined {
  if ("create" in relayed && "credential" in result)
    return publicKeyCredential(win, result.credential, relayed.create);
  if ("get" in relayed && "assertion" in result) return publicKeyAssertion(win, result.assertion);
  return undefined;
}

/**
 * Hands one request to the content script and settles as it answers: the provider's credential,
 * the browser's own call (`native`), or a WebAuthn error. The page's abort signal and
 * timeout end it as they would the browser's call.
 */
function relay(
  win: PageWindow,
  relayed: Relayed,
  options: CredentialCreationOptions | CredentialRequestOptions,
  native: () => Promise<Credential | null>,
  ackWaitMs: number,
): Promise<Credential | null> {
  return new win.Promise((resolve, reject) => {
    const { signal } = options;
    if (signal?.aborted) return reject(signal.reason);
    const id = win.crypto.randomUUID();
    const started = Date.now();
    const post = (message: PageBridgeMessage) => win.postMessage(message, "/");
    const request: PageBridgeMessage = { bridge: BRIDGE_PAGE, id, ...relayed };
    const abort = () => post({ bridge: BRIDGE_PAGE, id, abort: true });

    function finish() {
      win.removeEventListener("message", onMessage);
      win.clearInterval(resend);
      win.clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    function runNative() {
      finish();
      native().then(resolve, reject);
    }
    function onMessage(event: MessageEvent) {
      if (event.source !== win || !isContentMessage(event.data, id)) return;
      if ("ack" in event.data) return win.clearInterval(resend);
      const { result } = event.data;
      if ("native" in result) return runNative();
      finish();
      const credential = credentialOf(win, relayed, result);
      if (credential) return resolve(credential);
      const error = "error" in result ? result.error : "NotAllowedError";
      reject(new win.DOMException(ERROR_TEXT[error] ?? NOT_ALLOWED, error));
    }
    function onAbort() {
      abort();
      finish();
      reject(signal?.reason);
    }

    win.addEventListener("message", onMessage);
    signal?.addEventListener("abort", onAbort);
    post(request);
    const resend = win.setInterval(() => {
      if (Date.now() - started < ackWaitMs) return post(request);
      // A content script that starts after this still sees the abort and drops the request.
      abort();
      runNative();
    }, RESEND_MS);
    const timer = win.setTimeout(() => {
      abort();
      finish();
      reject(new win.DOMException(NOT_ALLOWED, "NotAllowedError"));
    }, timeoutOf(options.publicKey?.timeout));
  });
}

/** Mediation the provider takes: none given, `optional` or `required`; never conditional UI or `silent`. */
const relaysMediation = (options: object) => {
  const { mediation } = options as { mediation?: unknown };
  return mediation === undefined || mediation === "optional" || mediation === "required";
};

/**
 * Puts a Proxy of the browser's `name` method of `CredentialsContainer.prototype` in its place,
 * under its own property descriptor (name, length and `call` stay the browser's): `toRelayed`
 * picks the calls that go to the extension first.
 */
function wrap<O extends object>(
  win: PageWindow,
  name: "create" | "get",
  toRelayed: (options: O) => Relayed | undefined,
  ackWaitMs: number,
) {
  const proto = win.CredentialsContainer?.prototype;
  const descriptor = proto && Object.getOwnPropertyDescriptor(proto, name);
  if (!descriptor || typeof descriptor.value !== "function") return;
  const wrapped = new Proxy(descriptor.value as Call<O>, {
    apply(target, thisArg: unknown, args: Parameters<Call<O>>) {
      const [options] = args;
      const relayed =
        thisArg instanceof win.CredentialsContainer && options ? toRelayed(options) : undefined;
      const native = () => Reflect.apply(target, thisArg, args);
      if (!relayed || !options) return native();
      return relay(win, relayed, options, native, ackWaitMs);
    },
  });
  Object.defineProperty(proto, name, { ...descriptor, value: wrapped });
}

function createRelayed(options: CredentialCreationOptions): Relayed | undefined {
  if (!options.publicKey || (options as { mediation?: string }).mediation === "conditional")
    return undefined;
  const create = toCreateRequest(options.publicKey);
  return create && { create };
}

function getRelayed(options: CredentialRequestOptions): Relayed | undefined {
  if (!options.publicKey || !relaysMediation(options)) return undefined;
  if (OTHER_GET_TYPES.some((type) => type in options)) return undefined;
  const get = toGetRequest(options.publicKey);
  return get && { get };
}

/**
 * Wraps the page's `navigator.credentials.create` and `get` so a `publicKey` request goes
 * to the extension first.
 */
export function installWebAuthnWrapper(win: PageWindow, ackWaitMs = ACK_WAIT_MS): void {
  wrap(win, "create", createRelayed, ackWaitMs);
  wrap(win, "get", getRelayed, ackWaitMs);
}
