import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { fromString, toBase64 } from "@repo/util";
import { hkdf } from "./hash";
import { genKey, wipe } from "./util/secrets-utils";

const CHALLENGE_DOMAIN = fromString("lutrel/device-login/v1");
const DESKTOP_SIGNATURE_DOMAIN = fromString("lutrel/desktop-device-login/v1");
// DER prefix of an Ed25519 SubjectPublicKeyInfo (RFC 8410); the 32-byte key follows.
const ED25519_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

/** An ephemeral X25519 key pair for one device login. */
export function generateDeviceLoginKeyPair(): { privateKey: Uint8Array; publicKey: Uint8Array } {
  const privateKey = genKey();
  return { privateKey, publicKey: x25519.getPublicKey(privateKey) };
}

/**
 * The WebAuthn challenge of a device login. It covers both ephemeral keys, so
 * the authenticator's signature vouches for the key agreement, not only for
 * the server's nonce.
 */
export function deviceLoginChallenge(
  nonce: Uint8Array,
  serverPublicKey: Uint8Array,
  clientPublicKey: Uint8Array,
): Uint8Array {
  return sha256(concatBytes(CHALLENGE_DOMAIN, nonce, serverPublicKey, clientPublicKey));
}

/**
 * The session key of a device login, as bytes (the client keeps it so up to
 * `secretsStore.unlockSession`, which wipes it). The session and auth keys
 * derive from it like from OPAQUE's (`deriveSessionSecret`).
 */
export async function deviceSessionKeyBytes(
  privateKey: Uint8Array,
  peerPublicKey: Uint8Array,
  challenge: Uint8Array,
): Promise<Uint8Array> {
  const shared = x25519.getSharedSecret(privateKey, peerPublicKey);
  try {
    return await hkdf(shared, "deviceSessionKey", challenge);
  } finally {
    wipe(shared);
  }
}

/** `deviceSessionKeyBytes` as base64, the server's form. */
export async function deviceSessionKey(
  privateKey: Uint8Array,
  peerPublicKey: Uint8Array,
  challenge: Uint8Array,
): Promise<string> {
  const key = await deviceSessionKeyBytes(privateKey, peerPublicKey, challenge);
  try {
    return toBase64(key);
  } finally {
    wipe(key);
  }
}

/**
 * What the desktop app's device key signs for a device login: the challenge under a purpose tag
 * of its own, so its signatures never pass for anything else (ADR 0004).
 */
export function desktopDeviceLoginMessage(challenge: Uint8Array): Uint8Array {
  return concatBytes(DESKTOP_SIGNATURE_DOMAIN, challenge);
}

/**
 * The desktop app's device key (an Ed25519 secret key), derived from its Touch ID secret: it
 * exists only while that keychain item does, so a change of the enrolled fingers ends it too.
 */
export async function desktopDeviceKey(touchIdSecret: Uint8Array): Promise<Uint8Array> {
  return await hkdf(touchIdSecret, "desktopDeviceKey");
}

/** The device key's public half as the server stores a device credential: SPKI DER, base64. */
export function desktopDevicePublicKey(deviceKey: Uint8Array): string {
  return toBase64(concatBytes(ED25519_SPKI_PREFIX, ed25519.getPublicKey(deviceKey)));
}

/** The device login's proof from the desktop app: an Ed25519 signature (base64) over the challenge. */
export function signDesktopDeviceLogin(deviceKey: Uint8Array, challenge: Uint8Array): string {
  return toBase64(ed25519.sign(desktopDeviceLoginMessage(challenge), deviceKey));
}
