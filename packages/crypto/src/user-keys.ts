import { equalBytes } from "@noble/ciphers/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type {
  EncryptedVaultMeta,
  RecoveryKeySchema,
  RecoveryWrapSchema,
  SealedPendingLink,
  SealedPendingRecovery,
  SealedVaultKit,
  ServerKeyWrap,
  VaultKeyLink,
  VaultKeyWrap,
  VaultMeta,
} from "@repo/schema";
import { fromBase64, fromString, toBase64 } from "@repo/util";
import { decryptXChaChaWithAAD, encryptXChaChaWithAAD } from "./encryption";
import { deriveRecoveryAuthKey, hashRecoveryAuthKey, hkdf } from "./hash";
import { hkdfInfo } from "./util/constants";
import { genKey, genSalt, wipe } from "./util/secrets-utils";
import { encryptVaultMeta } from "./vault-data";

/*
 * Key hierarchy (ADR 0001 D3, ADR 0007):
 *
 *   passwordKEK (device) ─┐
 *   serverKEK (server) ───┼─wrap─► accountKey ──wrap─► vaultKey[vaultId] ──► records
 *   recoveryKEK ──────────┘                            │
 *                                             wrap─► previous vaultKey ──► older records
 *
 * Wraps carry AEAD associated data so a ciphertext only opens in its own slot.
 * The account key's AAD is purpose-only: a wrap belonging to another user already
 * fails on the wrong KEK. The server's copy has its own, so neither it nor a
 * device's wrap can be taken for the other. Vault
 * keys are bound to their vault and key version, so the server can't hand back
 * one of the user's vault keys in place of another.
 */

const ACCOUNT_KEY_AAD = fromString("lutrel/account-key/v1");
const PENDING_RECOVERY_AAD = fromString("lutrel/pending-recovery/v1");
const PENDING_LINK_AAD = fromString("lutrel/pending-link/v1");
const VAULT_KIT_AAD = fromString("lutrel/vault-kit/v1");

function vaultKeyAad(vaultId: string, keyVersion: number): Uint8Array {
  return fromString(`lutrel/vault-key/v1/${vaultId}/${keyVersion}`);
}

function previousVaultKeyAad(vaultId: string, keyVersion: number): Uint8Array {
  return fromString(`lutrel/previous-vault-key/v1/${vaultId}/${keyVersion}`);
}

/** Wrap the account key under a KEK (password, recovery or biometric). */
export function wrapAccountKey(
  kek: Uint8Array,
  accountKey: Uint8Array,
): [encryptedAccountKey: string, nonce: string] {
  return encryptXChaChaWithAAD(kek, accountKey, ACCOUNT_KEY_AAD);
}

/** Constant-time comparison of two account keys. */
export function sameAccountKey(a: Uint8Array, b: Uint8Array): boolean {
  return equalBytes(a, b);
}

/** Throws when the KEK doesn't match the wrap (AEAD tag failure). */
export function unwrapAccountKey(
  kek: Uint8Array,
  encryptedAccountKey: string,
  nonce: string,
): Uint8Array {
  return decryptXChaChaWithAAD(kek, encryptedAccountKey, nonce, ACCOUNT_KEY_AAD);
}

/** The server's wrap of the account key, under a KEK from OPAQUE's export key (ADR 0007). Wipes neither input. */
export async function wrapAccountKeyForServer(
  exportKey: Uint8Array,
  accountKey: Uint8Array,
): Promise<ServerKeyWrap> {
  const serverKek = await hkdf(exportKey, "serverAccountKey");
  try {
    const [encryptedAccountKey, accountKeyEncryptionNonce] = encryptXChaChaWithAAD(
      serverKek,
      accountKey,
      hkdfInfo.serverAccountKey,
    );
    return { encryptedAccountKey, accountKeyEncryptionNonce };
  } finally {
    wipe(serverKek);
  }
}

/** Throws when the export key isn't the one of the registration the wrap was made with. */
export async function unwrapServerAccountKey(
  exportKey: Uint8Array,
  wrap: ServerKeyWrap,
): Promise<Uint8Array> {
  const serverKek = await hkdf(exportKey, "serverAccountKey");
  try {
    return decryptXChaChaWithAAD(
      serverKek,
      wrap.encryptedAccountKey,
      wrap.accountKeyEncryptionNonce,
      hkdfInfo.serverAccountKey,
    );
  } finally {
    wipe(serverKek);
  }
}

export function wrapVaultKey(
  accountKey: Uint8Array,
  vaultKey: Uint8Array,
  vaultId: string,
  keyVersion: number,
): VaultKeyWrap {
  const [encryptedVaultKey, vaultKeyEncryptionNonce] = encryptXChaChaWithAAD(
    accountKey,
    vaultKey,
    vaultKeyAad(vaultId, keyVersion),
  );
  return { vaultId, keyVersion, encryptedVaultKey, vaultKeyEncryptionNonce };
}

/** Throws when the wrap was made for another vault / key version, or tampered with. */
export function unwrapVaultKey(accountKey: Uint8Array, wrap: VaultKeyWrap): Uint8Array {
  return decryptXChaChaWithAAD(
    accountKey,
    wrap.encryptedVaultKey,
    wrap.vaultKeyEncryptionNonce,
    vaultKeyAad(wrap.vaultId, wrap.keyVersion),
  );
}

/**
 * Wrap a vault's key `keyVersion` under the key that replaces it (a rotation):
 * whoever holds the newer key can open the older one, never the other way.
 */
export function wrapPreviousVaultKey(
  newVaultKey: Uint8Array,
  previousVaultKey: Uint8Array,
  vaultId: string,
  keyVersion: number,
): VaultKeyLink {
  const [encryptedVaultKey, vaultKeyEncryptionNonce] = encryptXChaChaWithAAD(
    newVaultKey,
    previousVaultKey,
    previousVaultKeyAad(vaultId, keyVersion),
  );
  return { keyVersion, encryptedVaultKey, vaultKeyEncryptionNonce };
}

/**
 * Open a vault's earlier key with the key one version above it. Throws when
 * the link was made for another vault / key version, or tampered with.
 */
export function unwrapPreviousVaultKey(
  newerVaultKey: Uint8Array,
  vaultId: string,
  link: VaultKeyLink,
): Uint8Array {
  return decryptXChaChaWithAAD(
    newerVaultKey,
    link.encryptedVaultKey,
    link.vaultKeyEncryptionNonce,
    previousVaultKeyAad(vaultId, link.keyVersion),
  );
}

/**
 * Rotate a vault's key: a fresh key at the next version, wrapped under the
 * account key; the current key wrapped under the new one (`previousKey`, so
 * the history stays readable); the metadata re-encrypted with the new key.
 */
export function rotateVaultKey(
  accountKey: Uint8Array,
  currentVaultKey: Uint8Array,
  vaultId: string,
  currentKeyVersion: number,
  meta: VaultMeta,
): VaultKeyWrap & EncryptedVaultMeta & { previousKey: VaultKeyLink } {
  const vaultKey = genKey();
  try {
    return {
      ...wrapVaultKey(accountKey, vaultKey, vaultId, currentKeyVersion + 1),
      ...encryptVaultMeta(vaultKey, vaultId, meta),
      previousKey: wrapPreviousVaultKey(vaultKey, currentVaultKey, vaultId, currentKeyVersion),
    };
  } finally {
    wipe(vaultKey);
  }
}

/**
 * A fresh vault (random id + key, first key version): its key wrapped under the
 * account key and its metadata encrypted with the vault key.
 */
export function createVault(
  accountKey: Uint8Array,
  meta: VaultMeta,
): VaultKeyWrap & EncryptedVaultMeta & { keyVersion: 1; previousKeys: VaultKeyLink[] } {
  const vaultKey = genKey();
  const vaultId = crypto.randomUUID();
  try {
    return {
      ...wrapVaultKey(accountKey, vaultKey, vaultId, 1),
      ...encryptVaultMeta(vaultKey, vaultId, meta),
      keyVersion: 1,
      previousKeys: [],
    };
  } finally {
    wipe(vaultKey);
  }
}

/**
 * Wrap the account key under a fresh recovery key (HKDF, no Argon2), with the
 * server-side recovery verifier.
 *
 * @param accountKey the account key to wrap. It is not wiped.
 * @returns the recovery wrap + verifier and the new recoveryKey (show to the
 *   user once, never send to the server; the caller wipes it)
 */
export async function generateRecoveryKeys(
  accountKey: Uint8Array,
  recoveryKey: Uint8Array = genKey(),
): Promise<RecoveryKeySchema & { recoveryKey: Uint8Array }> {
  const recoveryKekSaltData = genSalt();

  const recoveryKek = await hkdf(recoveryKey, "recoveryRootKey", recoveryKekSaltData);
  const recoveryAuthKey = await deriveRecoveryAuthKey(recoveryKey);
  const recoveryVerifier = toBase64(await hashRecoveryAuthKey(recoveryAuthKey));

  const [encryptedAccountKeyRecovery, accountKeyEncryptionNonceRecovery] = wrapAccountKey(
    recoveryKek,
    accountKey,
  );
  const recoveryKekSalt = toBase64(recoveryKekSaltData);

  for (const buf of [recoveryKekSaltData, recoveryKek, recoveryAuthKey]) wipe(buf);

  return {
    // only show to user, never sent to backend
    recoveryKey,
    recoveryKekSalt,
    recoveryVerifier,
    encryptedAccountKeyRecovery,
    accountKeyEncryptionNonceRecovery,
  };
}

/**
 * Tells one recovery wrap from another without keeping it: a SHA-256 of the wrap as the server hands it
 * out (no verifier). It opens nothing, and neither the wrap nor a key can be read back from it.
 */
export function recoveryWrapFingerprint(wrap: RecoveryWrapSchema): string {
  const { recoveryKekSalt, encryptedAccountKeyRecovery, accountKeyEncryptionNonceRecovery } = wrap;
  const fields = [recoveryKekSalt, encryptedAccountKeyRecovery, accountKeyEncryptionNonceRecovery];
  return toBase64(sha256(fromString(["lutrel/recovery-wrap/v1", ...fields].join("|"))));
}

/**
 * Decrypt the recovery copy of the account key. Throws when the recovery key
 * doesn't match the wrap (AEAD tag failure).
 */
export async function unwrapAccountKeyWithRecoveryKey(
  recoveryKey: Uint8Array,
  wrap: RecoveryWrapSchema,
): Promise<Uint8Array> {
  const recoveryKek = await hkdf(recoveryKey, "recoveryRootKey", fromBase64(wrap.recoveryKekSalt));
  try {
    return unwrapAccountKey(
      recoveryKek,
      wrap.encryptedAccountKeyRecovery,
      wrap.accountKeyEncryptionNonceRecovery,
    );
  } finally {
    wipe(recoveryKek);
  }
}

/** Encrypt a pending recovery (`PendingRecovery`, serialized) under the account key. */
export function sealPendingRecovery(
  accountKey: Uint8Array,
  plaintext: Uint8Array,
): SealedPendingRecovery {
  const [ciphertext, nonce] = encryptXChaChaWithAAD(accountKey, plaintext, PENDING_RECOVERY_AAD);
  return { ciphertext, nonce };
}

/** Throws when the account key doesn't open it (AEAD tag failure). */
export function openPendingRecovery(
  accountKey: Uint8Array,
  sealed: SealedPendingRecovery,
): Uint8Array {
  return decryptXChaChaWithAAD(accountKey, sealed.ciphertext, sealed.nonce, PENDING_RECOVERY_AAD);
}

/** Encrypt a pending link (`PendingLink`, serialized) under the account key (ADR 0008 D4, Linking). */
export function sealPendingLink(accountKey: Uint8Array, plaintext: Uint8Array): SealedPendingLink {
  const [ciphertext, nonce] = encryptXChaChaWithAAD(accountKey, plaintext, PENDING_LINK_AAD);
  return { ciphertext, nonce };
}

/** Throws when the account key doesn't open it, or it is a pending recovery's seal. */
export function openPendingLink(accountKey: Uint8Array, sealed: SealedPendingLink): Uint8Array {
  return decryptXChaChaWithAAD(accountKey, sealed.ciphertext, sealed.nonce, PENDING_LINK_AAD);
}
/** Encrypt what is printed on the vault's own emergency kit (`VaultKit`) under the account key. */
export function sealVaultKit(accountKey: Uint8Array, plaintext: Uint8Array): SealedVaultKit {
  const [ciphertext, nonce] = encryptXChaChaWithAAD(accountKey, plaintext, VAULT_KIT_AAD);
  return { ciphertext, nonce };
}

/** Throws when the account key doesn't open it, or it is another pending entry's seal. */
export function openVaultKit(accountKey: Uint8Array, sealed: SealedVaultKit): Uint8Array {
  return decryptXChaChaWithAAD(accountKey, sealed.ciphertext, sealed.nonce, VAULT_KIT_AAD);
}
