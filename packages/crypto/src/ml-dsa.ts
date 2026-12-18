import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { wipe } from "./util/secrets-utils";

// ML-DSA-44 (FIPS 204) for the extension's post-quantum passkeys. A key is stored as its 32-byte
// seed in the PKCS8 seed form of RFC 9881, so the key itself names its algorithm.

export const ML_DSA_44_SEED_BYTES = 32;
export const ML_DSA_44_PUBLIC_KEY_BYTES = 1312;
export const ML_DSA_44_SIGNATURE_BYTES = 2420;

/** AlgorithmIdentifier of id-ml-dsa-44 (2.16.840.1.101.3.4.3.17), parameters absent (RFC 9881). */
const ALGORITHM_ID = [0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x11];
/** PrivateKeyInfo { version 0, ALGORITHM_ID, OCTET STRING { seed [0] IMPLICIT OCTET STRING (32) } }. */
const PKCS8_PREFIX = [0x30, 0x34, 0x02, 0x01, 0x00, ...ALGORITHM_ID, 0x04, 0x22, 0x80, 0x20];
/** SubjectPublicKeyInfo { ALGORITHM_ID, BIT STRING (no unused bits) of the 1312-byte key }. */
const SPKI_PREFIX = [0x30, 0x82, 0x05, 0x32, ...ALGORITHM_ID, 0x03, 0x82, 0x05, 0x21, 0x00];

function checkLength(bytes: Uint8Array, length: number, what: string) {
  if (bytes.length !== length) throw new Error(`ML-DSA-44: a ${what} is ${length} bytes`);
}

/** A fresh ML-DSA-44 seed (FIPS 204 ξ): the whole private key. */
export function generateMlDsa44Seed(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(ML_DSA_44_SEED_BYTES));
}

/** The seed's expanded secret key, handed to `use` and wiped after it. */
function withSecretKey<T>(
  seed: Uint8Array,
  use: (secretKey: Uint8Array, publicKey: Uint8Array) => T,
): T {
  checkLength(seed, ML_DSA_44_SEED_BYTES, "seed");
  const { secretKey, publicKey } = ml_dsa44.keygen(seed);
  try {
    return use(secretKey, publicKey);
  } finally {
    wipe(secretKey);
  }
}

/** The public key of an ML-DSA-44 seed (raw, 1312 bytes). */
export function mlDsa44PublicKey(seed: Uint8Array): Uint8Array {
  return withSecretKey(seed, (_secretKey, publicKey) => publicKey);
}

/** A pure ML-DSA-44 signature (empty context, hedged) of `message`, 2420 bytes. */
export function signMlDsa44(seed: Uint8Array, message: Uint8Array): Uint8Array {
  return withSecretKey(seed, (secretKey) => ml_dsa44.sign(message, secretKey));
}

/** The seed as PKCS8 in RFC 9881's seed form. */
export function mlDsa44Pkcs8(seed: Uint8Array): Uint8Array {
  checkLength(seed, ML_DSA_44_SEED_BYTES, "seed");
  return Uint8Array.from([...PKCS8_PREFIX, ...seed]);
}

/** The seed of an ML-DSA-44 PKCS8 in seed form; undefined for any other key. */
export function mlDsa44SeedFromPkcs8(pkcs8: Uint8Array): Uint8Array | undefined {
  if (pkcs8.length !== PKCS8_PREFIX.length + ML_DSA_44_SEED_BYTES) return undefined;
  if (!PKCS8_PREFIX.every((byte, i) => pkcs8[i] === byte)) return undefined;
  return pkcs8.slice(PKCS8_PREFIX.length);
}

/** The public key as SubjectPublicKeyInfo DER (RFC 9881), what WebAuthn's `getPublicKey()` returns. */
export function mlDsa44Spki(publicKey: Uint8Array): Uint8Array {
  checkLength(publicKey, ML_DSA_44_PUBLIC_KEY_BYTES, "public key");
  return Uint8Array.from([...SPKI_PREFIX, ...publicKey]);
}
