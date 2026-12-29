import { createHash, createPublicKey, type KeyObject, verify } from "node:crypto";
import { isDesktopDevicePublicKey, verifyDesktopDeviceLogin } from "@repo/crypto";
import { COSE_ALG, DESKTOP_KEY_ALG } from "@repo/schema";

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const AUTH_DATA_MIN_LENGTH = 37;

type StoredCredential = {
  publicKey: Uint8Array;
  algorithm: number;
  signCount: number;
};

type Assertion = {
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
  signature: Uint8Array;
};

/** A device login's proof: a WebAuthn assertion, or the desktop device key's signatures alone. */
type DeviceProof = {
  authenticatorData?: Uint8Array | undefined;
  clientDataJSON?: Uint8Array | undefined;
  signature: Uint8Array;
};

type AssertionResult = { ok: true; signCount: number } | { ok: false; reason: string };

/**
 * A WebAuthn credential's public key, when it is of the type its algorithm names
 * (P-256 for ES256, Ed25519 for EdDSA, RSA for RS256). Undefined otherwise.
 */
export function credentialKey(publicKey: Uint8Array, algorithm: number): KeyObject | undefined {
  let key: KeyObject;
  try {
    key = createPublicKey({ key: Buffer.from(publicKey), format: "der", type: "spki" });
  } catch {
    return undefined;
  }
  const { asymmetricKeyType: type, asymmetricKeyDetails: details } = key;
  if (algorithm === COSE_ALG.ES256 && type === "ec" && details?.namedCurve === "prime256v1")
    return key;
  if (algorithm === COSE_ALG.EdDSA && type === "ed25519") return key;
  if (algorithm === COSE_ALG.RS256 && type === "rsa" && (details?.modulusLength ?? 0) >= 2048)
    return key;
  return undefined;
}

/** Whether a device login could verify with this key: what an enrollment may register. */
export function isSupportedPublicKey(publicKey: Uint8Array, algorithm: number): boolean {
  return algorithm === DESKTOP_KEY_ALG
    ? isDesktopDevicePublicKey(publicKey)
    : credentialKey(publicKey, algorithm) !== undefined;
}

type Failure = Extract<AssertionResult, { ok: false }>;

type Expected = { challenge: Uint8Array; origins: ReadonlyMap<string, string> };

function fail(reason: string): Failure {
  return { ok: false, reason };
}

/** `verify` throws on a malformed signature: that is a bad signature too. */
function signatureValid(
  digest: string | null,
  data: Buffer,
  key: KeyObject,
  signature: Uint8Array,
): boolean {
  try {
    return verify(digest, data, key, Buffer.from(signature));
  } catch {
    return false;
  }
}

/** The rpId configured for the client data's origin, once its type, challenge and origin check out. */
function clientDataRpId(clientDataJSON: Uint8Array, expected: Expected): string | Failure {
  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    clientData = JSON.parse(Buffer.from(clientDataJSON).toString("utf8"));
  } catch {
    return fail("client_data");
  }
  if (clientData.type !== "webauthn.get") return fail("type");
  if (clientData.challenge !== Buffer.from(expected.challenge).toString("base64url"))
    return fail("challenge");
  if (clientData.crossOrigin === true) return fail("cross_origin");

  const rpId =
    typeof clientData.origin === "string" ? expected.origins.get(clientData.origin) : undefined;
  return rpId ?? fail("origin");
}

/** The signature counter, once the authenticator data names the rpId and the user was verified. */
function authDataSignCount(authData: Buffer, rpId: string): number | Failure {
  if (authData.length < AUTH_DATA_MIN_LENGTH) return fail("auth_data");
  const rpIdHash = createHash("sha256").update(rpId).digest();
  if (!authData.subarray(0, 32).equals(rpIdHash)) return fail("rp_id");
  const flags = authData[32] ?? 0;
  if (!(flags & FLAG_USER_PRESENT) || !(flags & FLAG_USER_VERIFIED))
    return fail("user_verification");
  return authData.readUInt32BE(33);
}

function assertionSigned(assertion: Assertion, credential: StoredCredential): boolean | Failure {
  const key = credentialKey(credential.publicKey, credential.algorithm);
  if (!key) return fail("key");
  const signed = Buffer.concat([
    Buffer.from(assertion.authenticatorData),
    createHash("sha256").update(Buffer.from(assertion.clientDataJSON)).digest(),
  ]);
  const digest = credential.algorithm === COSE_ALG.EdDSA ? null : "sha256";
  return signatureValid(digest, signed, key, assertion.signature);
}

/**
 * Checks a WebAuthn assertion (`navigator.credentials.get`) against a stored
 * credential: the expected challenge, an allowed origin and the relying party
 * configured for it (`origins`: origin → rpId; never read from the client data),
 * user presence and verification (the biometric), the signature and a growing
 * signature counter.
 */
export function verifyAssertion(
  assertion: Assertion,
  credential: StoredCredential,
  expected: Expected,
): AssertionResult {
  // Its holder can sign any bytes: a made-up assertion would vouch for no user verification.
  if (credential.algorithm === DESKTOP_KEY_ALG) return fail("key");

  const rpId = clientDataRpId(assertion.clientDataJSON, expected);
  if (typeof rpId !== "string") return rpId;
  const signCount = authDataSignCount(Buffer.from(assertion.authenticatorData), rpId);
  if (typeof signCount !== "number") return signCount;

  const signed = assertionSigned(assertion, credential);
  if (signed !== true) return signed === false ? fail("signature") : signed;

  // Platform authenticators may not count at all (always 0).
  if ((signCount !== 0 || credential.signCount !== 0) && signCount <= credential.signCount)
    return fail("sign_count");

  return { ok: true, signCount };
}

/**
 * Checks a device login's proof against the stored credential: a WebAuthn credential takes only a
 * full assertion (`verifyAssertion`); the desktop app's device key (`DESKTOP_KEY_ALG`, ADR 0004)
 * only its Ed25519 and ML-DSA-65 signatures over the tagged challenge, never an assertion envelope.
 */
export function verifyDeviceProof(
  proof: DeviceProof,
  credential: StoredCredential,
  expected: Expected,
): AssertionResult {
  const { authenticatorData, clientDataJSON, signature } = proof;
  if (credential.algorithm !== DESKTOP_KEY_ALG) {
    if (!authenticatorData || !clientDataJSON) return { ok: false, reason: "assertion" };
    return verifyAssertion({ authenticatorData, clientDataJSON, signature }, credential, expected);
  }
  if (authenticatorData || clientDataJSON) return { ok: false, reason: "assertion" };

  if (!isDesktopDevicePublicKey(credential.publicKey)) return fail("key");
  if (!verifyDesktopDeviceLogin(credential.publicKey, signature, expected.challenge))
    return fail("signature");
  // The key has no counter: the stored one stays (0).
  return { ok: true, signCount: credential.signCount };
}
