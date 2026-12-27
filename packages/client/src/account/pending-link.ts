import {
  openPendingLink,
  openVaultKit,
  type SecretKey,
  sealPendingLink,
  sealVaultKit,
  wipe,
} from "@repo/crypto";
import {
  type PendingLink,
  pendingLinkSchema,
  type RecoveryKeySchema,
  type SealedPendingLink,
  type SealedVaultKit,
  type VaultKit,
  vaultKitSchema,
} from "@repo/schema";
import { fromBase64, fromString, toBase64 } from "@repo/util";

/**
 * What a link with a secret key registers, only for `email` (normalized; ADR 0008 D4, Linking).
 * The caller wipes `secretKey`.
 */
export type LinkKeys = { email: string; secretKey: SecretKey; recovery: RecoveryKeySchema };

/** Seal the link's keys under the account key, for the profile database. */
export function sealLinkKeys(accountKey: Uint8Array, { email, secretKey, recovery }: LinkKeys) {
  const pending: PendingLink = { email, secretKey: toBase64(secretKey), recovery };
  const plaintext = fromString(JSON.stringify(pending));
  try {
    return sealPendingLink(accountKey, plaintext);
  } finally {
    wipe(plaintext);
  }
}

/** A stored pending link, opened. Throws when the account key doesn't open it or it is malformed. */
export function openLinkKeys(accountKey: Uint8Array, sealed: SealedPendingLink): LinkKeys {
  const plaintext = openPendingLink(accountKey, sealed);
  try {
    const { email, secretKey, recovery } = pendingLinkSchema.parse(
      JSON.parse(new TextDecoder().decode(plaintext)),
    );
    return { email, secretKey: fromBase64(secretKey), recovery };
  } finally {
    wipe(plaintext);
  }
}
/** Seal what the vault's own emergency kit says under the account key, for the profile database. */
export function sealOwnKit(accountKey: Uint8Array, kit: VaultKit): SealedVaultKit {
  return sealVaultKit(accountKey, fromString(JSON.stringify(kit)));
}

/** Throws when the account key doesn't open it or it is malformed. */
export function openOwnKit(accountKey: Uint8Array, sealed: SealedVaultKit): VaultKit {
  return vaultKitSchema.parse(
    JSON.parse(new TextDecoder().decode(openVaultKit(accountKey, sealed))),
  );
}
