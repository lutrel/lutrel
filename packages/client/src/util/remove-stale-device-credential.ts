import { logError } from "@repo/util";
import type { PreferencesStore } from "../preferences/PreferencesStore";
import { staleDeviceCredentialKey } from "../preferences/preference-keys";

/**
 * The server keeps the credential of a biometric unlock the OS dropped (`BiometricGoneError`); once a
 * password unlock is online, remove it. Best-effort: a failure leaves it noted for the next one.
 */
export async function removeStaleDeviceCredential(
  trpc: {
    user: { removeDeviceCredential: { mutate(input: { credentialId: string }): Promise<unknown> } };
  },
  preferences: PreferencesStore,
  profileId: string,
) {
  const key = staleDeviceCredentialKey(profileId);
  const credentialId = preferences.get(key);
  if (!credentialId) return;
  try {
    await trpc.user.removeDeviceCredential.mutate({ credentialId });
    preferences.remove(key);
  } catch (e) {
    logError("Removing the stale device credential failed", e);
  }
}
