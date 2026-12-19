import { equalBytes, type SecretKey, wipe } from "@repo/crypto";
import { logError } from "@repo/util";
import type { useStore } from "../providers/StoreProvider";

type SecretKeyStore = Pick<ReturnType<typeof useStore>, "loadSecretKey" | "saveSecretKey">;

/**
 * The key a login uses (ADR 0008 D4, "Which key a login uses"): the one given (`null`: none), else
 * the profile's stored one. A copy either way, the caller wipes it.
 */
export async function chosenSecretKey(
  store: SecretKeyStore,
  profileId: string,
  given?: SecretKey | null,
): Promise<SecretKey | null> {
  if (given !== undefined) return given?.slice() ?? null;
  try {
    return await store.loadSecretKey(profileId);
  } catch (e) {
    // Read as none: a login without the key fails, and the form asks for it.
    logError("Reading the stored secret key failed", e);
    return null;
  }
}

/**
 * Rule 1 of ADR 0008 D4: after a checked login, the profile stores exactly the key it used, and
 * `null` deletes the stored one. Never throws: a key left unstored costs one more prompt.
 */
export async function storeProvenSecretKey(
  store: SecretKeyStore,
  profileId: string,
  used: SecretKey | null,
): Promise<void> {
  try {
    const stored = await store.loadSecretKey(profileId);
    const same = stored && used ? equalBytes(stored, used) : stored === used;
    if (stored) wipe(stored);
    if (!same) await store.saveSecretKey(profileId, used);
  } catch (e) {
    logError("Storing the secret key failed", e);
  }
}
