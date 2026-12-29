import { ed25519 } from "@noble/curves/ed25519.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { fromString, toBase64 } from "@repo/util";
import { hkdf } from "./hash";
import { wipe } from "./util/secrets-utils";

// The desktop app's device key (ADR 0004): Ed25519 and ML-DSA-65 (FIPS 204, pure, empty context).
// Key, public key and signature are each the Ed25519 half, then the ML-DSA half, of fixed sizes.

const SIGNATURE_DOMAIN = fromString("lutrel/desktop-device-login/v2");
const SEED_BYTES = 32;
const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const PUBLIC_KEY_BYTES = ED25519_PUBLIC_KEY_BYTES + 1952;
const SIGNATURE_BYTES = ED25519_SIGNATURE_BYTES + 3309;

/**
 * What the device key signs for a device login: the challenge under a purpose tag of its own, so
 * its signatures never pass for anything else (ADR 0004).
 */
export function desktopDeviceLoginMessage(challenge: Uint8Array): Uint8Array {
  return concatBytes(SIGNATURE_DOMAIN, challenge);
}

/**
 * The device key (both seeds), derived from the app's Touch ID secret: it exists only while that
 * keychain item does, so a change of the enrolled fingers ends it too.
 */
export async function desktopDeviceKey(touchIdSecret: Uint8Array): Promise<Uint8Array> {
  return await hkdf(touchIdSecret, "desktopDeviceKey", undefined, 2 * SEED_BYTES);
}

/** The ML-DSA half's expanded keys, handed to `use`; the secret one is wiped after it. */
function withMlDsaKeys<T>(
  deviceKey: Uint8Array,
  use: (keys: { secretKey: Uint8Array; publicKey: Uint8Array }) => T,
): T {
  const keys = ml_dsa65.keygen(deviceKey.subarray(SEED_BYTES));
  try {
    return use(keys);
  } finally {
    wipe(keys.secretKey);
  }
}

/** The device key's public half as the server stores a device credential, base64. */
export function desktopDevicePublicKey(deviceKey: Uint8Array): string {
  const ed25519Key = ed25519.getPublicKey(deviceKey.subarray(0, SEED_BYTES));
  return withMlDsaKeys(deviceKey, ({ publicKey }) => toBase64(concatBytes(ed25519Key, publicKey)));
}

/** Whether the bytes have the size of a device public key with both halves. */
export function isDesktopDevicePublicKey(publicKey: Uint8Array): boolean {
  return publicKey.length === PUBLIC_KEY_BYTES;
}

/** The device login's proof from the desktop app: both signatures over the challenge, base64. */
export function signDesktopDeviceLogin(deviceKey: Uint8Array, challenge: Uint8Array): string {
  const message = desktopDeviceLoginMessage(challenge);
  const ed25519Signature = ed25519.sign(message, deviceKey.subarray(0, SEED_BYTES));
  return withMlDsaKeys(deviceKey, ({ secretKey }) =>
    toBase64(concatBytes(ed25519Signature, ml_dsa65.sign(message, secretKey))),
  );
}

/** Both signatures of `signDesktopDeviceLogin` hold: a missing or wrong half refuses the proof. */
export function verifyDesktopDeviceLogin(
  publicKey: Uint8Array,
  signature: Uint8Array,
  challenge: Uint8Array,
): boolean {
  if (!isDesktopDevicePublicKey(publicKey) || signature.length !== SIGNATURE_BYTES) return false;
  const message = desktopDeviceLoginMessage(challenge);
  // RFC 8032's strict check: noble's default (ZIP 215) takes small-order keys.
  const ed25519Valid = ed25519.verify(
    signature.subarray(0, ED25519_SIGNATURE_BYTES),
    message,
    publicKey.subarray(0, ED25519_PUBLIC_KEY_BYTES),
    { zip215: false },
  );
  const mlDsaValid = ml_dsa65.verify(
    signature.subarray(ED25519_SIGNATURE_BYTES),
    message,
    publicKey.subarray(ED25519_PUBLIC_KEY_BYTES),
  );
  return ed25519Valid && mlDsaValid;
}
