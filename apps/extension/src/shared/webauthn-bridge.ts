import { fromBase64Url, toBase64Url } from "./base64url";

// The page-world wrapper (content/webauthn.ts) and the content script talk over window.postMessage:
// the page sees all of it, so nothing secret goes through (see apps/extension/CLAUDE.md, Passkeys).
// No imports beyond base64url: the page-world bundle stays small and free of the extension's APIs.

/** Marks a message from the page-world wrapper. */
export const BRIDGE_PAGE = "lutrel:webauthn-page";
/** Marks a message from the content script to the page-world wrapper. */
export const BRIDGE_CONTENT = "lutrel:webauthn-content";

/** ES256 (ECDSA P-256, SHA-256): the provider's key when the site doesn't list ML-DSA-44. */
export const ES256 = -7;
/** ML-DSA-44 (FIPS 204; COSE, RFC 9964): the post-quantum key, made whenever the site lists it. */
export const ML_DSA_44 = -48;

/**
 * The algorithm the provider makes a passkey with for a request's `algorithms`: ML-DSA-44 when
 * listed, else ES256 (none listed: WebAuthn's default, which has it); undefined: neither.
 */
export function passkeyAlgorithm(algorithms: readonly number[]): number | undefined {
  if (algorithms.includes(ML_DSA_44)) return ML_DSA_44;
  return algorithms.length === 0 || algorithms.includes(ES256) ? ES256 : undefined;
}

/**
 * A `navigator.credentials.create` request's `publicKey` options as the extension reads them,
 * binary values in base64url. `rpId`: absent when the page gave none (its own host then).
 */
export type PasskeyCreateRequest = {
  rpId?: string;
  rpName: string;
  userId: string;
  userName: string;
  userDisplayName: string;
  challenge: string;
  /** The COSE algorithms of `pubKeyCredParams`, in the page's order; empty: WebAuthn's default. */
  algorithms: number[];
  residentKey?: string;
  requireResidentKey?: boolean;
  userVerification?: string;
  attachment?: string;
  /** The ids of `excludeCredentials`. */
  excludeCredentials: string[];
  /** The page asked for the `credProps` extension. */
  credProps: boolean;
};

/** A credential the provider made, as the page gets it; binary values in base64url. */
export type PasskeyCredential = {
  credentialId: string;
  clientDataJSON: string;
  attestationObject: string;
  authenticatorData: string;
  /** SPKI DER, for `getPublicKey()`. */
  publicKey: string;
  algorithm: number;
  transports: string[];
};

/**
 * A `navigator.credentials.get` request's `publicKey` options as the extension reads them, binary
 * values in base64url. `rpId`: absent when the page gave none (its own host then).
 */
export type PasskeyGetRequest = {
  rpId?: string;
  challenge: string;
  /** The ids of `allowCredentials`; empty: any passkey the vault holds for the rpId. */
  allowCredentials: string[];
  userVerification?: string;
};

/** An assertion the provider signed, as the page gets it; binary values in base64url. */
export type PasskeyAssertion = {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  /** Over `authenticatorData || SHA-256(clientDataJSON)`: ES256 DER-encoded, ML-DSA-44 raw. */
  signature: string;
  /** The record's user handle; absent when it holds none. */
  userHandle?: string;
};

/** How a sign-in ends: the provider's assertion, the browser's own `get`, or a cancel. */
export type PasskeyGetResult =
  | { assertion: PasskeyAssertion }
  | { native: true }
  | { error: "NotAllowedError" };

/**
 * How a request ends: the provider's credential, the browser's own `create` (the page's
 * request as it was), or a WebAuthn error (`NotAllowedError`: cancelled or timed out;
 * `InvalidStateError`: an excluded credential is in the vault).
 */
export type PasskeyCreateResult =
  | { credential: PasskeyCredential }
  | { native: true }
  | { error: "NotAllowedError" | "InvalidStateError" };

export type PasskeyResult = PasskeyCreateResult | PasskeyGetResult;

export type PageBridgeMessage =
  | { bridge: typeof BRIDGE_PAGE; id: string; create: PasskeyCreateRequest }
  | { bridge: typeof BRIDGE_PAGE; id: string; get: PasskeyGetRequest }
  | { bridge: typeof BRIDGE_PAGE; id: string; abort: true };

export type ContentBridgeMessage =
  | { bridge: typeof BRIDGE_CONTENT; id: string; ack: true }
  | { bridge: typeof BRIDGE_CONTENT; id: string; result: PasskeyResult };

type Options = Record<string, unknown>;

const isObject = (value: unknown): value is Options => typeof value === "object" && value !== null;

function bytesOf(value: unknown): Uint8Array | undefined {
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value))
    return new Uint8Array(
      value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength),
    );
  return undefined;
}

const encoded = (value: unknown) => {
  const bytes = bytesOf(value);
  return bytes && toBase64Url(bytes);
};

const optionalString = (value: unknown) => (typeof value === "string" ? value : undefined);

const objectOr = (value: unknown): Options => (isObject(value) ? value : {});
const listOr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The COSE algorithms of `pubKeyCredParams`, in the page's order. */
function algorithmsOf(pubKeyCredParams: unknown): number[] {
  const params = listOr(pubKeyCredParams);
  const algorithms = params.flatMap((param: unknown) =>
    isObject(param) && param.type === "public-key" && typeof param.alg === "number"
      ? [param.alg]
      : [],
  );
  // A list given without one usable entry is not WebAuthn's default: 0 (reserved in COSE) fits nothing.
  if (params.length > 0 && algorithms.length === 0) algorithms.push(0);
  return algorithms;
}

/** The `authenticatorSelection` fields the page set, each only when it is of its type. */
function selectionOf(authenticatorSelection: unknown) {
  const selection = objectOr(authenticatorSelection);
  const residentKey = optionalString(selection.residentKey);
  const userVerification = optionalString(selection.userVerification);
  const attachment = optionalString(selection.authenticatorAttachment);
  return {
    ...(residentKey !== undefined && { residentKey }),
    ...(selection.requireResidentKey === true && { requireResidentKey: true }),
    ...(userVerification !== undefined && { userVerification }),
    ...(attachment !== undefined && { attachment }),
  };
}

/** The ids of a credential list, without the entries that hold none. */
function credentialIds(list: unknown[], accepts: (entry: Options) => boolean = () => true) {
  return list.flatMap((entry: unknown) => {
    const id = isObject(entry) && accepts(entry) ? encoded(entry.id) : undefined;
    return id ? [id] : [];
  });
}

/**
 * The page's `publicKey` options as the extension reads them; undefined for options the browser
 * would refuse (a missing challenge, user or rp), which go to the browser's own `create` to fail there.
 */
export function toCreateRequest(publicKey: unknown): PasskeyCreateRequest | undefined {
  if (!isObject(publicKey) || !isObject(publicKey.rp) || !isObject(publicKey.user))
    return undefined;
  const { rp, user } = publicKey;
  const challenge = encoded(publicKey.challenge);
  const userId = encoded(user.id);
  if (!challenge || !userId || typeof rp.name !== "string" || typeof user.name !== "string")
    return undefined;
  const rpId = optionalString(rp.id);
  return {
    ...(rpId !== undefined && { rpId }),
    rpName: rp.name,
    userId,
    userName: user.name,
    userDisplayName: optionalString(user.displayName) ?? "",
    challenge,
    algorithms: algorithmsOf(publicKey.pubKeyCredParams),
    ...selectionOf(publicKey.authenticatorSelection),
    excludeCredentials: credentialIds(listOr(publicKey.excludeCredentials)),
    credProps: objectOr(publicKey.extensions).credProps === true,
  };
}

/**
 * The page's `publicKey` options for `get` as the extension reads them; undefined for options the
 * browser would refuse (no challenge) or an `allowCredentials` list without one usable id.
 */
export function toGetRequest(publicKey: unknown): PasskeyGetRequest | undefined {
  if (!isObject(publicKey)) return undefined;
  const challenge = encoded(publicKey.challenge);
  if (!challenge) return undefined;
  const allow = listOr(publicKey.allowCredentials);
  const allowCredentials = credentialIds(allow, (entry) => entry.type === "public-key");
  // An empty list would mean "any passkey": a list of nothing usable must not widen to that.
  if (allow.length > 0 && allowCredentials.length === 0) return undefined;
  const rpId = optionalString(publicKey.rpId);
  const userVerification = optionalString(publicKey.userVerification);
  return {
    ...(rpId !== undefined && { rpId }),
    challenge,
    allowCredentials,
    ...(userVerification !== undefined && { userVerification }),
  };
}

/** The bytes of a base64url value the content script sent, as a fresh ArrayBuffer. */
export function bufferOf(text: string): ArrayBuffer {
  const bytes = fromBase64Url(text) ?? new Uint8Array();
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}
