import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import { fromString, toBase64 } from "@repo/util";
import { hkdf } from "./hash";
import { genKey, wipe } from "./util/secrets-utils";

const CHALLENGE_DOMAIN = fromString("lutrel/device-login/v2");

/** The server's ephemeral X-Wing key pair for one device login; the private key is its 32-byte seed. */
export function generateDeviceLoginKeyPair(): { privateKey: Uint8Array; publicKey: Uint8Array } {
  const privateKey = genKey();
  return { privateKey, publicKey: xwing.getPublicKey(privateKey) };
}

/**
 * The client's side of the key exchange: a fresh secret and its ciphertext for the server's
 * ephemeral key. Throws on a public key that isn't X-Wing's. The caller wipes `sharedSecret`.
 */
export function encapsulateDeviceLogin(serverPublicKey: Uint8Array): {
  ciphertext: Uint8Array;
  sharedSecret: Uint8Array;
} {
  const { cipherText, sharedSecret } = xwing.encapsulate(serverPublicKey);
  return { ciphertext: cipherText, sharedSecret };
}

/**
 * The server's side: the secret of the client's ciphertext, which the caller wipes. Throws on a
 * malformed ciphertext; a well-formed one for another key opens a secret nobody else has.
 */
export function decapsulateDeviceLogin(
  privateKey: Uint8Array,
  clientCiphertext: Uint8Array,
): Uint8Array {
  return xwing.decapsulate(clientCiphertext, privateKey);
}

/**
 * The WebAuthn challenge of a device login. It covers the whole key exchange, so
 * the authenticator's signature vouches for the session key, not only for
 * the server's nonce.
 */
export function deviceLoginChallenge(
  nonce: Uint8Array,
  serverPublicKey: Uint8Array,
  clientCiphertext: Uint8Array,
): Uint8Array {
  return sha256(concatBytes(CHALLENGE_DOMAIN, nonce, serverPublicKey, clientCiphertext));
}

/**
 * The session key of a device login, as bytes (the client keeps it so up to
 * `secretsStore.unlockSession`, which wipes it). The session and auth keys
 * derive from it like from OPAQUE's (`deriveSessionSecret`).
 */
export async function deviceSessionKeyBytes(
  sharedSecret: Uint8Array,
  challenge: Uint8Array,
): Promise<Uint8Array> {
  return await hkdf(sharedSecret, "deviceSessionKey", challenge);
}

/** `deviceSessionKeyBytes` as base64, the server's form. */
export async function deviceSessionKey(
  sharedSecret: Uint8Array,
  challenge: Uint8Array,
): Promise<string> {
  const key = await deviceSessionKeyBytes(sharedSecret, challenge);
  try {
    return toBase64(key);
  } finally {
    wipe(key);
  }
}
