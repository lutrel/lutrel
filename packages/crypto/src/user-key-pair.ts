import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { equalBytes } from "@noble/ciphers/utils.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, randomBytes } from "@noble/hashes/utils.js";
import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import type { UserKeyPair } from "@repo/schema";
import { fromBase64, fromString, toBase64 } from "@repo/util";
import { decryptXChaChaWithAAD, encryptXChaChaWithAAD } from "./encryption";
import { hkdf } from "./hash";
import { wipe } from "./util/secrets-utils";

// The user's sharing keypair (ADR 0006): an X-Wing key (X25519 + ML-KEM-768) to seal to, and a
// separate X25519 key that authenticates the sender. Created once (packages/crypto/CLAUDE.md, Wraps).

const KEY_BYTES = 32;
const NONCE_BYTES = 24;
const TAG_BYTES = 16;
const KEM_PUBLIC_KEY_BYTES = 1216;
const KEM_CIPHERTEXT_BYTES = 1120;
/** `kemPublicKey ‖ authPublicKey`: what `user.publicKey` holds, base64. */
export const USER_PUBLIC_KEY_BYTES = KEM_PUBLIC_KEY_BYTES + KEY_BYTES;
/** `kemSeed ‖ authPrivateKey`, wrapped by the account key. */
const USER_PRIVATE_KEY_BYTES = 2 * KEY_BYTES;

/** A keypair whose private key `unwrapUserPrivateKey` checked against `publicKey`. */
export type UserSecretKeyPair = { privateKey: Uint8Array; publicKey: string };

function privateKeyAad(keyVersion: number): Uint8Array {
  return fromString(`lutrel/user-private-key/v2/${keyVersion}`);
}

/** Throws on anything but a v2 public key: the X25519-only format of v1 is refused. */
function splitPublicKey(publicKeyB64: string) {
  const bytes = fromBase64(publicKeyB64);
  if (bytes.length !== USER_PUBLIC_KEY_BYTES) throw new Error("Unsupported public key format");
  return {
    bytes,
    kem: bytes.subarray(0, KEM_PUBLIC_KEY_BYTES),
    auth: bytes.subarray(KEM_PUBLIC_KEY_BYTES),
  };
}

function splitPrivateKey(privateKey: Uint8Array) {
  if (privateKey.length !== USER_PRIVATE_KEY_BYTES) {
    throw new Error("Unsupported private key format");
  }
  return { kemSeed: privateKey.subarray(0, KEY_BYTES), auth: privateKey.subarray(KEY_BYTES) };
}

function publicKeyOf(privateKey: Uint8Array): Uint8Array {
  const { kemSeed, auth } = splitPrivateKey(privateKey);
  return concatBytes(xwing.getPublicKey(kemSeed), x25519.getPublicKey(auth));
}

/** A fresh keypair (first key version), the private key wrapped under the account key. */
export function createUserKeyPair(accountKey: Uint8Array): UserKeyPair & { keyVersion: 1 } {
  const privateKey = randomBytes(USER_PRIVATE_KEY_BYTES);
  try {
    const keyVersion = 1;
    const [encryptedPrivateKey, privateKeyEncryptionNonce] = encryptXChaChaWithAAD(
      accountKey,
      privateKey,
      privateKeyAad(keyVersion),
    );
    return {
      keyVersion,
      publicKey: toBase64(publicKeyOf(privateKey)),
      encryptedPrivateKey,
      privateKeyEncryptionNonce,
    };
  } finally {
    wipe(privateKey);
  }
}

/**
 * Unwrap the private key. Throws when the wrap doesn't open (wrong account key,
 * other key version, tampered) or either half doesn't belong to the wrap's
 * public key, so a server can't pair a public key with someone else's private key.
 */
export function unwrapUserPrivateKey(accountKey: Uint8Array, keyPair: UserKeyPair): Uint8Array {
  const publicKey = splitPublicKey(keyPair.publicKey);
  const privateKey = decryptXChaChaWithAAD(
    accountKey,
    keyPair.encryptedPrivateKey,
    keyPair.privateKeyEncryptionNonce,
    privateKeyAad(keyPair.keyVersion),
  );
  try {
    if (!equalBytes(publicKeyOf(privateKey), publicKey.bytes)) {
      throw new Error("Private key doesn't match the public key");
    }
  } catch (e) {
    wipe(privateKey);
    throw e;
  }
  return privateKey;
}

/**
 * Short verification code for a public key (both halves): 30 digits in groups
 * of five. Both sides display it and compare out of band, so a server handing
 * out its own key (or half of one) in place of the invitee's is detected. ~100
 * bits, out of reach of a second-preimage search for a matching key.
 */
export function publicKeyFingerprint(publicKeyB64: string): string {
  const digest = sha256(
    concatBytes(fromString("lutrel/public-key-fingerprint/v2"), splitPublicKey(publicKeyB64).bytes),
  );
  const groups: string[] = [];
  for (let i = 0; i < 30; i += 5) {
    // 40 bits per group, reduced to five digits (bias ~1e-7, irrelevant here).
    let chunk = 0;
    for (const byte of digest.subarray(i, i + 5)) chunk = chunk * 256 + byte;
    groups.push(String(chunk % 100_000).padStart(5, "0"));
  }
  return groups.join(" ");
}

function splitBox(sealedB64: string) {
  const sealed = fromBase64(sealedB64);
  if (sealed.length < KEM_CIPHERTEXT_BYTES + NONCE_BYTES + TAG_BYTES) {
    throw new Error("Sealed box too short");
  }
  return {
    kemCiphertext: sealed.subarray(0, KEM_CIPHERTEXT_BYTES),
    nonce: sealed.subarray(KEM_CIPHERTEXT_BYTES, KEM_CIPHERTEXT_BYTES + NONCE_BYTES),
    ciphertext: sealed.subarray(KEM_CIPHERTEXT_BYTES + NONCE_BYTES),
  };
}

async function sealKey(
  kemShared: Uint8Array,
  staticShared: Uint8Array,
  kemCiphertext: Uint8Array,
  recipientPk: Uint8Array,
  senderPk: Uint8Array,
) {
  // Both secrets in, the KEM ciphertext and both whole public keys in the salt: the key
  // is bound to this encapsulation, this recipient and this sender (HPKE's auth mode).
  const ikm = concatBytes(kemShared, staticShared);
  try {
    return await hkdf(ikm, "sealKey", concatBytes(kemCiphertext, recipientPk, senderPk));
  } finally {
    wipe(ikm);
  }
}

/**
 * Encrypt to a public key, authenticated by the sender's static key (in the
 * style of HPKE's auth mode): X-Wing to the recipient and sender × recipient
 * X25519 → HKDF → XChaCha20-Poly1305. Only the holder of the recipient's
 * private key can open it (also after a quantum computer breaks X25519, as long
 * as ML-KEM holds), and only with the sender's public key: a server can't forge
 * an invite in a member's name (ADR 0006) without that member's private key.
 *
 * @param aad context the ciphertext is bound to (e.g. vault id + key version);
 *   `unsealFromPublicKey` must pass the same
 * @returns base64 of `kemCiphertext ‖ nonce ‖ ciphertext`
 */
export async function sealToPublicKey(
  sender: UserSecretKeyPair,
  recipientPublicKeyB64: string,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Promise<string> {
  const recipient = splitPublicKey(recipientPublicKeyB64);
  const senderPk = splitPublicKey(sender.publicKey).bytes;
  const secrets: Uint8Array[] = [];
  try {
    const { cipherText, sharedSecret } = xwing.encapsulate(recipient.kem);
    secrets.push(sharedSecret);
    // Throws on a low-order recipient key (all-zero shared secret).
    const staticShared = x25519.getSharedSecret(
      splitPrivateKey(sender.privateKey).auth,
      recipient.auth,
    );
    secrets.push(staticShared);
    const key = await sealKey(sharedSecret, staticShared, cipherText, recipient.bytes, senderPk);
    secrets.push(key);
    const nonce = randomBytes(NONCE_BYTES);
    const ciphertext = xchacha20poly1305(key, nonce, aad).encrypt(plaintext);
    return toBase64(concatBytes(cipherText, nonce, ciphertext));
  } finally {
    for (const secret of secrets) wipe(secret);
  }
}

/**
 * Open a `sealToPublicKey` box from `senderPublicKeyB64`. Throws on the wrong
 * recipient key, another sender, the wrong AAD or tampering.
 */
export async function unsealFromPublicKey(
  recipient: UserSecretKeyPair,
  senderPublicKeyB64: string,
  sealedB64: string,
  aad: Uint8Array,
): Promise<Uint8Array> {
  const { kemCiphertext, nonce, ciphertext } = splitBox(sealedB64);
  const sender = splitPublicKey(senderPublicKeyB64);
  const recipientPk = splitPublicKey(recipient.publicKey).bytes;
  const { kemSeed, auth } = splitPrivateKey(recipient.privateKey);

  const secrets: Uint8Array[] = [];
  try {
    const kemShared = xwing.decapsulate(kemCiphertext, kemSeed);
    secrets.push(kemShared);
    const staticShared = x25519.getSharedSecret(auth, sender.auth);
    secrets.push(staticShared);
    const key = await sealKey(kemShared, staticShared, kemCiphertext, recipientPk, sender.bytes);
    secrets.push(key);
    return xchacha20poly1305(key, nonce, aad).decrypt(ciphertext);
  } finally {
    for (const secret of secrets) wipe(secret);
  }
}

/**
 * Encrypt to a public key without a sender key (a sealed box): X-Wing → HKDF →
 * XChaCha20-Poly1305. Anyone can seal, only the recipient's private key opens
 * it. For what the server writes for a user but must not read back.
 *
 * @returns base64 of `kemCiphertext ‖ nonce ‖ ciphertext`
 */
export async function sealAnonymous(
  recipientPublicKeyB64: string,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Promise<string> {
  const recipient = splitPublicKey(recipientPublicKeyB64);
  const secrets: Uint8Array[] = [];
  try {
    const { cipherText, sharedSecret } = xwing.encapsulate(recipient.kem);
    secrets.push(sharedSecret);
    const key = await hkdf(
      sharedSecret,
      "anonymousSealKey",
      concatBytes(cipherText, recipient.bytes),
    );
    secrets.push(key);
    const nonce = randomBytes(NONCE_BYTES);
    const ciphertext = xchacha20poly1305(key, nonce, aad).encrypt(plaintext);
    return toBase64(concatBytes(cipherText, nonce, ciphertext));
  } finally {
    for (const secret of secrets) wipe(secret);
  }
}

/** Open a `sealAnonymous` box. Throws on the wrong key, the wrong AAD or tampering. */
export async function openAnonymousSeal(
  recipient: UserSecretKeyPair,
  sealedB64: string,
  aad: Uint8Array,
): Promise<Uint8Array> {
  const { kemCiphertext, nonce, ciphertext } = splitBox(sealedB64);
  const recipientPk = splitPublicKey(recipient.publicKey).bytes;
  const secrets: Uint8Array[] = [];
  try {
    const shared = xwing.decapsulate(kemCiphertext, splitPrivateKey(recipient.privateKey).kemSeed);
    secrets.push(shared);
    const key = await hkdf(shared, "anonymousSealKey", concatBytes(kemCiphertext, recipientPk));
    secrets.push(key);
    return xchacha20poly1305(key, nonce, aad).decrypt(ciphertext);
  } finally {
    for (const secret of secrets) wipe(secret);
  }
}

export const ACCOUNT_EVENT_DEVICE_AAD = fromString("lutrel/account-event-device/v2");

function vaultKeySealAad(vaultId: string, keyVersion: number): Uint8Array {
  return fromString(`lutrel/vault-key-seal/v2/${vaultId}/${keyVersion}`);
}

/**
 * Seal a vault key to a member's public key (an invite, or the new key after a
 * rotation), from the sender's keypair. Bound to the vault and key version.
 */
export async function sealVaultKey(
  sender: UserSecretKeyPair,
  recipientPublicKeyB64: string,
  vaultKey: Uint8Array,
  vaultId: string,
  keyVersion: number,
): Promise<string> {
  return await sealToPublicKey(
    sender,
    recipientPublicKeyB64,
    vaultKey,
    vaultKeySealAad(vaultId, keyVersion),
  );
}

/** Open a `sealVaultKey` box. Throws unless `senderPublicKeyB64` sealed it for this slot. */
export async function openSealedVaultKey(
  recipient: UserSecretKeyPair,
  senderPublicKeyB64: string,
  sealedB64: string,
  vaultId: string,
  keyVersion: number,
): Promise<Uint8Array> {
  return await unsealFromPublicKey(
    recipient,
    senderPublicKeyB64,
    sealedB64,
    vaultKeySealAad(vaultId, keyVersion),
  );
}
