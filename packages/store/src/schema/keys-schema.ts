import {
  BIOMETRIC_KEY,
  BIOMETRIC_REQUIRED_KEY,
  type BiometricKeyMaterial,
  SECRET_KEY_BYTES,
  type SecretKey,
} from "@repo/crypto";
import {
  ACCOUNT_KEY_MATERIAL_KEYS,
  type AccountKeyMaterial,
  argonParamsSchema,
  type RecoveryKeySchema,
  type RecoveryWrapSchema,
  recoveryKeySchema,
  recoveryWrapSchema,
  type SealedPendingLink,
  type SealedPendingRecovery,
  type SealedVaultKit,
  sealedPendingLinkSchema,
  sealedPendingRecoverySchema,
  sealedVaultKitSchema,
  type UserPublicKey,
  userKeyPairSchema,
  userPublicKeySchema,
} from "@repo/schema";
import { fromString } from "@repo/util";
import { eq, inArray, sql } from "drizzle-orm";
import type { LocalDb } from "../local-db";
import { keyMaterial } from "./tables";

export async function clearKeysTable(db: LocalDb) {
  await db.delete(keyMaterial);
}

/** Upsert key/value pairs in one statement, so a partial write can't happen. */
async function upsertEntries(entries: [key: string, value: string][], db: LocalDb) {
  if (entries.length === 0) return;
  await db
    .insert(keyMaterial)
    .values(entries.map(([key, value]) => ({ key, value })))
    .onConflictDoUpdate({ target: keyMaterial.key, set: { value: sql`excluded.value` } });
}

async function getEntries(keys: readonly string[], db: LocalDb): Promise<Record<string, string>> {
  const rows = await db
    .select()
    .from(keyMaterial)
    .where(inArray(keyMaterial.key, [...keys]));
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

export async function upsertAccountKey(material: AccountKeyMaterial, db: LocalDb): Promise<void> {
  await upsertEntries(
    // `passwordKekParams` and `userKeyPair` are structured; `getAccountKey` parses them back.
    Object.entries(material).map(([key, value]) => [
      key,
      typeof value === "string" ? value : JSON.stringify(value),
    ]),
    db,
  );
}

export async function getAccountKey(db: LocalDb): Promise<AccountKeyMaterial | null> {
  const res = await getEntries(ACCOUNT_KEY_MATERIAL_KEYS, db);
  if (Object.keys(res).length < ACCOUNT_KEY_MATERIAL_KEYS.length) return null;

  // A corrupt entry counts as nothing stored (no offline unlock until the next
  // online login rewrites it) instead of throwing at every app start.
  let passwordKekParams: unknown;
  let userKeyPair: unknown;
  try {
    passwordKekParams = JSON.parse(res.passwordKekParams ?? "");
    userKeyPair = JSON.parse(res.userKeyPair ?? "");
  } catch {
    return null;
  }
  const parsedParams = argonParamsSchema.safeParse(passwordKekParams);
  const parsedKeyPair = userKeyPairSchema.safeParse(userKeyPair);
  if (!parsedParams.success || !parsedKeyPair.success) return null;

  return {
    ...res,
    passwordKekParams: parsedParams.data,
    userKeyPair: parsedKeyPair.data,
  } as AccountKeyMaterial;
}

/**
 * RECOVERY KEY: the recovery wrap of the account key. A local profile keeps the
 * verifier with it until linking uploads both (ADR 0001 D9); a linked one keeps
 * the server's wrap only, for a reset while offline (D10 amended).
 */

const RECOVERY_KEY_MATERIAL_KEYS = Object.keys(recoveryKeySchema.shape);

export async function upsertRecoveryKey(material: RecoveryKeySchema, db: LocalDb): Promise<void> {
  await upsertEntries(Object.entries(recoveryKeySchema.parse(material)), db);
}

export async function getRecoveryKey(db: LocalDb): Promise<RecoveryKeySchema | null> {
  const res = await getEntries(RECOVERY_KEY_MATERIAL_KEYS, db);
  const parsed = recoveryKeySchema.safeParse(res);
  return parsed.success ? parsed.data : null;
}

async function clearRecoveryKey(db: LocalDb): Promise<void> {
  await db.delete(keyMaterial).where(inArray(keyMaterial.key, RECOVERY_KEY_MATERIAL_KEYS));
}

/** Replace whatever recovery material is stored with the wrap alone (a linked profile's). */
export async function replaceRecoveryWrap(wrap: RecoveryWrapSchema, db: LocalDb): Promise<void> {
  const parsed = recoveryWrapSchema.parse(wrap);
  await clearRecoveryKey(db);
  await upsertEntries(Object.entries(parsed), db);
}

/** Null only while a profile's database holds no account key material yet: every profile kind,
 * local or linked, stores the wrap with its key set (ADR 0001 D10, amended 2026-11-22). */
export async function getRecoveryWrap(db: LocalDb): Promise<RecoveryWrapSchema | null> {
  const res = await getEntries(Object.keys(recoveryWrapSchema.shape), db);
  const parsed = recoveryWrapSchema.safeParse(res);
  return parsed.success ? parsed.data : null;
}

/** One entry holding a seal under the account key; a corrupt one reads as none. */
function sealedEntry<T extends SealedPendingRecovery>(
  key: string,
  schema: typeof sealedPendingRecoverySchema,
) {
  return {
    set: async (sealed: T, db: LocalDb) => {
      await upsertEntries([[key, JSON.stringify(sealed)]], db);
    },
    get: async (db: LocalDb): Promise<T | null> => {
      const value = (await getEntries([key], db))[key];
      if (value === undefined) return null;
      try {
        const parsed = schema.safeParse(JSON.parse(value));
        return parsed.success ? (parsed.data as T) : null;
      } catch {
        return null;
      }
    },
    clear: async (db: LocalDb): Promise<void> => {
      await db.delete(keyMaterial).where(eq(keyMaterial.key, key));
    },
  };
}

/**
 * PENDING RECOVERY: a linked profile's password reset done offline, waiting
 * for the server (encrypted under the account key).
 */
const pendingRecovery = sealedEntry<SealedPendingRecovery>(
  "pendingRecovery",
  sealedPendingRecoverySchema,
);
export const setPendingRecovery = pendingRecovery.set;
export const getPendingRecovery = pendingRecovery.get;
export const clearPendingRecovery = pendingRecovery.clear;

/**
 * PENDING LINK: a local profile's link with a secret key, from before its registration until a
 * checked login (ADR 0008 D4, Linking; encrypted under the account key).
 */
const pendingLink = sealedEntry<SealedPendingLink>("pendingLink", sealedPendingLinkSchema);
export const setPendingLink = pendingLink.set;
export const getPendingLink = pendingLink.get;
export const clearPendingLink = pendingLink.clear;

/** VAULT KIT: what a local profile's own emergency kit says (encrypted under the account key). */
const vaultKit = sealedEntry<SealedVaultKit>("vaultKit", sealedVaultKitSchema);
export const setVaultKit = vaultKit.set;
export const getVaultKit = vaultKit.get;
export const clearVaultKit = vaultKit.clear;

/**
 * SECRET KEY: the account's secret key on web and the extension (ADR 0008 D4), the ASCII of its
 * canonical form. It lives and dies with the profile database.
 */

const SECRET_KEY_KEY = "secretKey";
const CANONICAL_SECRET_KEY = new RegExp(`^L1[0-9A-HJKMNP-TV-Z]{${SECRET_KEY_BYTES - 2}}$`);

/** A malformed entry reads as none: the next login asks for the key. */
export async function getSecretKey(db: LocalDb): Promise<SecretKey | null> {
  const value = (await getEntries([SECRET_KEY_KEY], db))[SECRET_KEY_KEY];
  return value !== undefined && CANONICAL_SECRET_KEY.test(value) ? fromString(value) : null;
}

/** `null` deletes the stored key. */
export async function setSecretKey(secretKey: SecretKey | null, db: LocalDb): Promise<void> {
  if (secretKey) await upsertEntries([[SECRET_KEY_KEY, String.fromCharCode(...secretKey)]], db);
  else await db.delete(keyMaterial).where(eq(keyMaterial.key, SECRET_KEY_KEY));
}

export async function upsertBiometricKey(
  biometricKey: BiometricKeyMaterial,
  db: LocalDb,
): Promise<void> {
  await upsertEntries(Object.entries(biometricKey), db);
}

export async function getBiometricKey(db: LocalDb): Promise<BiometricKeyMaterial | null> {
  const res = await getEntries(BIOMETRIC_KEY, db);
  if (BIOMETRIC_REQUIRED_KEY.some((key) => res[key] === undefined)) return null;

  return res as BiometricKeyMaterial;
}

export async function clearBiometricKey(db: LocalDb): Promise<void> {
  await db.delete(keyMaterial).where(inArray(keyMaterial.key, [...BIOMETRIC_KEY]));
}

/**
 * PEER KEYS: the public keys other users sealed vault keys from (ADR 0001 D7),
 * pinned on first use (or when the user verified the fingerprint, accepting an
 * invite). A later key from the same user that differs is refused: a server
 * swapping in its own key for a member's would have to do so from the start.
 */

const PEER_KEY_PREFIX = "peerKey:";

export async function getPeerKey(userId: string, db: LocalDb): Promise<UserPublicKey | null> {
  const value = (await getEntries([PEER_KEY_PREFIX + userId], db))[PEER_KEY_PREFIX + userId];
  if (value === undefined) return null;
  // A corrupt row reads as no pin (pinned again on next use), never as an error for every sharing call.
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    return null;
  }
  const parsed = userPublicKeySchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export async function setPeerKey(userId: string, key: UserPublicKey, db: LocalDb) {
  const { keyVersion, publicKey } = key;
  await upsertEntries([[PEER_KEY_PREFIX + userId, JSON.stringify({ keyVersion, publicKey })]], db);
}

/**
 * REMOVED PEERS: members this device saw leave a vault's membership (it removed
 * them). A key update for that vault sealed by one of them is refused: they
 * still know the key before the rotation and could chain a forged one to it.
 * Cleared when this device invites them again.
 */

const REMOVED_PEER_PREFIX = "removedPeer:";

const removedPeerKey = (vaultId: string, userId: string) =>
  `${REMOVED_PEER_PREFIX}${vaultId}:${userId}`;

export async function isPeerRemoved(vaultId: string, userId: string, db: LocalDb) {
  const key = removedPeerKey(vaultId, userId);
  return (await getEntries([key], db))[key] !== undefined;
}

export async function setPeerRemoved(
  vaultId: string,
  userId: string,
  removed: boolean,
  db: LocalDb,
) {
  const key = removedPeerKey(vaultId, userId);
  if (removed) await upsertEntries([[key, new Date().toISOString()]], db);
  else await db.delete(keyMaterial).where(eq(keyMaterial.key, key));
}
