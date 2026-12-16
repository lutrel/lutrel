import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, randomBytes } from "@noble/hashes/utils.js";
import { fromString } from "@repo/util";
import { wipe } from "./util/secrets-utils";

// The extension's side of the desktop app's pairing and unlock (docs/architecture/native-messaging.md);
// the app's is apps/desktop/src-tauri/src/native_messaging/protocol.rs.
export const NATIVE_PAIR_CONTEXT = "lutrel-native-pair-v1\0";
export const NATIVE_CODE_CONTEXT = "lutrel-native-pair-code-v1\0";
export const NATIVE_UNLOCK_CONTEXT = "lutrel-native-unlock-v1\0";
export const NATIVE_ANSWER_CONTEXT = "lutrel-native-unlock-answer-v1\0";
export const NATIVE_NONCE_LENGTH = 32;
const CODE_MODULUS = 1_000_000n;

/** The encrypted login bundle of an `ok` unlock answer, decoded from base64. */
export type NativeSealedAnswer = { epk: Uint8Array; nonce: Uint8Array; ciphertext: Uint8Array };

/** A new Ed25519 secret key (its 32-byte seed): it signs the requests and opens the answers. */
export function newNativePairingKey(): Uint8Array {
  return randomBytes(32);
}

export function nativePublicKey(secretKey: Uint8Array): Uint8Array {
  return ed25519.getPublicKey(secretKey);
}

export function newNativePairingNonce(): Uint8Array {
  return randomBytes(NATIVE_NONCE_LENGTH);
}

/** `pair_request`'s commitment to the nonce the extension reveals only after the app's challenge. */
export function nativePairingCommitment(extensionNonce: Uint8Array): Uint8Array {
  return sha256(extensionNonce);
}

/** `pair_confirm`'s signature: over the whole exchange, so the code and the key go together. */
export function signNativePairing(
  secretKey: Uint8Array,
  appNonce: Uint8Array,
  extensionNonce: Uint8Array,
): Uint8Array {
  const key = nativePublicKey(secretKey);
  const transcript = concatBytes(
    fromString(NATIVE_PAIR_CONTEXT),
    key,
    nativePairingCommitment(extensionNonce),
    appNonce,
    extensionNonce,
  );
  return ed25519.sign(transcript, secretKey);
}

/** The six digits the user types into the app: the first 8 bytes of the hash, big-endian, mod 10^6. */
export function nativePairingCode(
  publicKey: Uint8Array,
  appNonce: Uint8Array,
  extensionNonce: Uint8Array,
): string {
  const digest = sha256(
    concatBytes(fromString(NATIVE_CODE_CONTEXT), publicKey, appNonce, extensionNonce),
  );
  const number = new DataView(digest.buffer, digest.byteOffset, 8).getBigUint64(0);
  return (number % CODE_MODULUS).toString().padStart(6, "0");
}

function counterBytes(counter: number): Uint8Array {
  if (!Number.isSafeInteger(counter) || counter < 1) throw new Error("Invalid unlock counter");
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(counter));
  return bytes;
}

export function nativeUnlockMessage(publicKey: Uint8Array, counter: number): Uint8Array {
  return concatBytes(fromString(NATIVE_UNLOCK_CONTEXT), publicKey, counterBytes(counter));
}

/** `unlock`'s signature over the key and the counter (8 bytes, big-endian). */
export function signNativeUnlock(secretKey: Uint8Array, counter: number): Uint8Array {
  return ed25519.sign(nativeUnlockMessage(nativePublicKey(secretKey), counter), secretKey);
}

function answerKey(shared: Uint8Array, epk: Uint8Array, recipient: Uint8Array, counter: number) {
  const info = concatBytes(
    fromString(NATIVE_ANSWER_CONTEXT),
    epk,
    recipient,
    counterBytes(counter),
  );
  return hkdf(sha256, shared, undefined, info, 32);
}

/**
 * Opens the login bundle the app sealed to this key's X25519 form for the unlock with `counter`;
 * throws for any other key or counter, or a changed answer. The caller wipes the result.
 */
export function openNativeUnlockAnswer(
  secretKey: Uint8Array,
  counter: number,
  { epk, nonce, ciphertext }: NativeSealedAnswer,
): Uint8Array {
  const recipient = ed25519.utils.toMontgomery(nativePublicKey(secretKey));
  const scalar = ed25519.utils.toMontgomerySecret(secretKey);
  let shared: Uint8Array | undefined;
  let key: Uint8Array | undefined;
  try {
    shared = x25519.getSharedSecret(scalar, epk);
    key = answerKey(shared, epk, recipient, counter);
    return xchacha20poly1305(key, nonce).decrypt(ciphertext);
  } finally {
    wipe(scalar);
    if (shared) wipe(shared);
    if (key) wipe(key);
  }
}
