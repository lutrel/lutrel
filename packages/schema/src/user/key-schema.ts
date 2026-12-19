import z from "zod";
import { canonicalBase64 } from "../base64-schema";
import { emailSchema } from "./email-schema";

type ArgonBounds = {
  tMin: number;
  tMax: number;
  mMin: number;
  mMax: number;
  mMultipleOf: number;
  pMin: number;
  pMax: number;
};

const argonBounds: ArgonBounds = {
  tMin: 3,
  tMax: 4,
  mMin: 64 * 1024,
  mMax: 256 * 1024,
  mMultipleOf: 64 * 1024,
  pMin: 1,
  pMax: 4,
};

export function setArgonBounds(partial: Partial<ArgonBounds>): void {
  Object.assign(argonBounds, partial);
}

export function getArgonBounds(): ArgonBounds {
  return { ...argonBounds };
}

/**
 * The Argon2id params of one of our password wraps (account, export file),
 * whoever sent or stored them: an unbounded `m` / `t` from a server, the disk
 * or a crafted backup would hang or exhaust the device at unlock.
 */
export const argonParamsSchema = z
  .object({
    t: z.number().int(),
    m: z.number().int(),
    p: z.number().int(),
  })
  .superRefine((v, ctx) => {
    if (v.t < argonBounds.tMin || v.t > argonBounds.tMax) {
      ctx.addIssue({
        code: "custom",
        message: `t must be between ${argonBounds.tMin} and ${argonBounds.tMax}`,
        path: ["t"],
      });
    }
    if (v.m < argonBounds.mMin || v.m > argonBounds.mMax || v.m % argonBounds.mMultipleOf !== 0) {
      ctx.addIssue({
        code: "custom",
        message: `m must be in [${argonBounds.mMin}, ${argonBounds.mMax}] and a multiple of ${argonBounds.mMultipleOf}`,
        path: ["m"],
      });
    }
    if (v.p < argonBounds.pMin || v.p > argonBounds.pMax) {
      ctx.addIssue({
        code: "custom",
        message: `p must be between ${argonBounds.pMin} and ${argonBounds.pMax}`,
        path: ["p"],
      });
    }
  });

export type ArgonParams = z.infer<typeof argonParamsSchema>;

// The recovery-key-wrapped copy of the account key (handed back during recovery).
export const recoveryWrapSchema = z.object({
  recoveryKekSalt: canonicalBase64().length(44),

  encryptedAccountKeyRecovery: canonicalBase64().length(64),
  accountKeyEncryptionNonceRecovery: canonicalBase64().length(32),
});

export const recoveryKeySchema = z.object({
  ...recoveryWrapSchema.shape,
  // SHA-256(HKDF(recoveryKey, "recovery-auth")) — lets the server check a
  // recovery request without ever seeing the recovery key.
  recoveryVerifier: canonicalBase64().length(44),
});

/** The account key under the Argon2id password KEK: made and kept on one device, never sent (ADR 0007). */
export const passwordKeySchema = z.object({
  passwordKekParams: argonParamsSchema,
  passwordKekSalt: canonicalBase64().length(44),

  encryptedAccountKey: canonicalBase64().length(64),
  accountKeyEncryptionNonce: canonicalBase64().length(32),
});

/** The server's copy of the account key, under a KEK from OPAQUE's export key (ADR 0007). */
export const serverKeyWrapSchema = z.object({
  encryptedAccountKey: canonicalBase64().length(64),
  accountKeyEncryptionNonce: canonicalBase64().length(32),
  // Refuses a device's password wrap, in types and on the server: its other fields are the same.
  passwordKekParams: z.never().optional(),
});

/** An account's key set on the server. */
export const userKeySchema = z.object({
  ...recoveryKeySchema.shape,
  ...serverKeyWrapSchema.shape,
});

/** A vault key wrapped by the account key; the AAD binds it to vaultId + keyVersion. */
export const vaultKeyWrapSchema = z.object({
  vaultId: z.uuid(),
  keyVersion: z.int32().positive(),
  encryptedVaultKey: canonicalBase64().length(64),
  vaultKeyEncryptionNonce: canonicalBase64().length(32),
});

/** The most key versions a vault can go through (`vault.rotateKey` refuses past it). */
export const MAX_VAULT_KEY_VERSION = 256;

/**
 * A vault's earlier key, wrapped by the key that replaced it (`keyVersion` + 1;
 * AAD: vaultId + keyVersion). A member holding the current key walks these
 * down to the older ones, which the history below a rotation is encrypted with.
 */
export const vaultKeyLinkSchema = z.object({
  keyVersion: z.int32().positive(),
  encryptedVaultKey: canonicalBase64().length(64),
  vaultKeyEncryptionNonce: canonicalBase64().length(32),
});

/**
 * Every earlier key of a vault at `keyVersion`, oldest first: exactly
 * versions 1 … keyVersion - 1.
 */
export function isCompleteKeyChain(
  keyVersion: number,
  previousKeys: readonly { keyVersion: number }[],
): boolean {
  return (
    previousKeys.length === keyVersion - 1 &&
    previousKeys.every((link, i) => link.keyVersion === i + 1)
  );
}

/** Sharing keypair (ADR 0006): X-Wing ‖ X25519 public key; both private seeds wrapped by the account key. */
export const userKeyPairSchema = z.object({
  keyVersion: z.int32().positive(),
  publicKey: canonicalBase64().length(1664),
  encryptedPrivateKey: canonicalBase64().length(108),
  privateKeyEncryptionNonce: canonicalBase64().length(32),
});

/** What other users get to see: the public half, for sealing a vault key to it. */
export const userPublicKeySchema = userKeyPairSchema.pick({ keyVersion: true, publicKey: true });

/** Look up another user's public key (to invite them). */
export const userPublicKeyInputSchema = z.object({ email: emailSchema });

export type RecoveryWrapSchema = z.infer<typeof recoveryWrapSchema>;
export type RecoveryKeySchema = z.infer<typeof recoveryKeySchema>;
export type PasswordKeySchema = z.infer<typeof passwordKeySchema>;
export type ServerKeyWrap = z.infer<typeof serverKeyWrapSchema>;
export type UserKeySchema = z.infer<typeof userKeySchema>;
export type VaultKeyWrap = z.infer<typeof vaultKeyWrapSchema>;
export type VaultKeyLink = z.infer<typeof vaultKeyLinkSchema>;
export type UserKeyPair = z.infer<typeof userKeyPairSchema>;
export type UserPublicKey = z.infer<typeof userPublicKeySchema>;

// for client: the account key material cached on the device for unlocking
// without the server. Whose account it is lives in the device profile.
export const ACCOUNT_KEY_MATERIAL_KEYS = [...Object.keys(passwordKeySchema.shape), "userKeyPair"];

export type AccountKeyMaterial = PasswordKeySchema & {
  userKeyPair: UserKeyPair;
};
