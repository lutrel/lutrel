import type { SecretKey } from "@repo/crypto";
import { secretsStore } from "@repo/store";
import type { ActiveProfile } from "../providers/StoreProvider";
import { parsePendingRecovery, pendingSecretKey } from "../recover";

/**
 * The secret key sealed in the profile's pending reset, which wins over the stored one while it
 * exists (ADR 0008 D4, D7): `null` none, `undefined` without a pending reset. The caller wipes it.
 * Needs the vault unlocked; throws when the seal doesn't open.
 */
export async function pendingResetSecretKey(
  active: Pick<ActiveProfile, "pendingRecovery" | "vault">,
): Promise<SecretKey | null | undefined> {
  if (!active.pendingRecovery) return undefined;
  const sealed = await active.vault.getPendingRecovery();
  if (!sealed) return undefined;
  return pendingSecretKey(parsePendingRecovery(secretsStore.openPendingRecovery(sealed)));
}
