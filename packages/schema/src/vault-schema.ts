import z from "zod";
import { canonicalBase64 } from "./base64-schema";
import {
  isCompleteKeyChain,
  MAX_VAULT_KEY_VERSION,
  vaultKeyLinkSchema,
  vaultKeyWrapSchema,
} from "./user/key-schema";

// Vaults (ADR 0001 D6). The server sees ids, kind, roles and key versions;
// everything a user would recognise a vault by is in the encrypted metadata.

/** `personal` is the default vault every account has exactly one of. */
export const vaultKindSchema = z.enum(["personal", "shared"]);

/** `owner` > `manage` (invite / remove, edit metadata) > `write` > `read`. */
export const vaultRoleSchema = z.enum(["owner", "manage", "write", "read"]);

export const VAULT_WRITE_ROLES = ["owner", "manage", "write"] as const;
export const VAULT_MANAGE_ROLES = ["owner", "manage"] as const;

/** The most members (pending invites included) a vault can have. */
export const MAX_VAULT_MEMBERS = 256;

/** The most vaults one user owns, the personal one included (`vault.create`, registration). */
export const MAX_VAULTS_PER_USER = 100;

/** The most invites waiting for one invitee (what bounds `vault.invitations`). */
export const MAX_PENDING_INVITES_PER_INVITEE = 100;

/** The most of them from one sender, so no single account fills an invitee's list. */
export const MAX_PENDING_INVITES_FROM_ONE_SENDER = 5;

/** The most invites one user has sent that nobody has accepted or declined yet. */
export const MAX_PENDING_INVITES_PER_SENDER = 200;

/** `sealVaultKey`'s box: X-Wing ciphertext ‖ nonce ‖ 32-byte key + tag (1192 bytes). */
export const sealedVaultKeySchema = canonicalBase64().length(1592);

/** A vault key sealed to one member's public key (ADR 0001 D7). */
export const memberKeySealSchema = z.object({
  userId: z.uuid(),
  recipientKeyVersion: z.int32().positive(),
  sealedVaultKey: sealedVaultKeySchema,
});

/** The decrypted vault metadata. */
export const vaultMetaSchema = z.object({
  name: z.string().trim().min(1).max(64),
  icon: z.string().max(32).optional(),
  color: z.string().max(32).optional(),
});

/** Vault metadata encrypted with the vault key (AAD: vaultId). */
export const encryptedVaultMetaSchema = z.object({
  encryptedMeta: canonicalBase64().max(2048),
  metaEncryptionNonce: canonicalBase64().length(32),
});

/** A vault's earlier keys, oldest first (`isCompleteKeyChain`). */
const previousKeysSchema = z.array(vaultKeyLinkSchema).max(MAX_VAULT_KEY_VERSION - 1);

/**
 * A vault the user is a member of: their wrap of its current key (the one new
 * records are encrypted with), the earlier keys (for the history below a
 * rotation), their role and its metadata.
 */
export const memberVaultSchema = z.object({
  ...vaultKeyWrapSchema.shape,
  ...encryptedVaultMetaSchema.shape,
  previousKeys: previousKeysSchema,
  kind: vaultKindSchema,
  role: vaultRoleSchema,
});

/** A new (non-default) vault, created on the client: id, key wrap and metadata. */
export const createVaultInputSchema = z.object({
  ...vaultKeyWrapSchema.shape,
  ...encryptedVaultMetaSchema.shape,
  keyVersion: z.literal(1),
});

/**
 * A vault as uploaded when linking a local vault (ADR 0001 D9): as it is on
 * the device, rotated or not, with its complete key chain.
 */
export const linkedVaultInputSchema = z
  .object({
    ...vaultKeyWrapSchema.shape,
    ...encryptedVaultMetaSchema.shape,
    keyVersion: z.int32().positive().max(MAX_VAULT_KEY_VERSION),
    previousKeys: previousKeysSchema,
  })
  .refine((vault) => isCompleteKeyChain(vault.keyVersion, vault.previousKeys), {
    message: "previousKeys must hold every key version below keyVersion",
  });

/**
 * Rotate a vault's key: the next key version wrapped under the caller's account
 * key, the current key wrapped under the new one (`previousKey`, its version is
 * `keyVersion - 1`), the metadata re-encrypted with the new key, and the new
 * key sealed to every other member and invitee (`memberKeys`) from the
 * caller's keypair (`senderKeyVersion`).
 */
export const rotateVaultKeyInputSchema = z
  .object({
    ...vaultKeyWrapSchema.shape,
    ...encryptedVaultMetaSchema.shape,
    keyVersion: z.int32().min(2).max(MAX_VAULT_KEY_VERSION),
    previousKey: vaultKeyLinkSchema,
    senderKeyVersion: z.int32().positive(),
    memberKeys: z.array(memberKeySealSchema).max(MAX_VAULT_MEMBERS),
  })
  .refine((input) => input.previousKey.keyVersion === input.keyVersion - 1, {
    message: "previousKey must be the key version below keyVersion",
  })
  .refine(
    (input) => new Set(input.memberKeys.map((m) => m.userId)).size === input.memberKeys.length,
    { message: "one seal per member" },
  );

export const updateVaultMetaInputSchema = z.object({
  vaultId: z.uuid(),
  ...encryptedVaultMetaSchema.shape,
});

/** Delete a vault: owners only, never the personal one. */
export const deleteVaultInputSchema = z.object({ vaultId: z.uuid() });

/** Whether a member with this role may write records into the vault. */
export function canWriteVault(role: VaultRole): boolean {
  return (VAULT_WRITE_ROLES as readonly VaultRole[]).includes(role);
}

/** Whether a member with this role may rename the vault, invite and remove members. */
export function canManageVault(role: VaultRole): boolean {
  return (VAULT_MANAGE_ROLES as readonly VaultRole[]).includes(role);
}

export type VaultKind = z.infer<typeof vaultKindSchema>;
export type VaultRole = z.infer<typeof vaultRoleSchema>;
export type VaultMeta = z.infer<typeof vaultMetaSchema>;
export type EncryptedVaultMeta = z.infer<typeof encryptedVaultMetaSchema>;
export type MemberVault = z.infer<typeof memberVaultSchema>;
export type LinkedVaultInput = z.infer<typeof linkedVaultInputSchema>;
export type RotateVaultKeyInput = z.infer<typeof rotateVaultKeyInputSchema>;
export type MemberKeySeal = z.infer<typeof memberKeySealSchema>;
