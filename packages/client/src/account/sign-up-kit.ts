import { normalizeEmail, recoveryWrapFingerprint } from "@repo/crypto";
import type { RecoveryWrapSchema } from "@repo/schema";
import type { PreferencesStore } from "../preferences/PreferencesStore";
import { signUpKitKey } from "../preferences/preference-keys";

// The kit saved at a sign-up nothing confirmed yet, remembered on the device until a sign-in to the
// email shows whose it is; see docs/architecture/auth.md (Registration and login).

/** In place of the fingerprints once a sign-in found another wrap; no base64 is this. */
const NOT_THE_ACCOUNTS = "not-the-accounts";

/** `wraps`: one per attempt with the kit, any of which may have made the account. */
export function rememberSignUpKit(
  preferences: PreferencesStore,
  email: string,
  wraps: readonly RecoveryWrapSchema[],
) {
  const fingerprints = wraps.map(recoveryWrapFingerprint);
  preferences.set(signUpKitKey(normalizeEmail(email)), fingerprints.join(" "));
}

/**
 * Before a password reset is sent: `wrap` may become the account's, and a sign-in that finds it must
 * not warn. Only next to a remembered kit; a finding already made stays.
 */
export function expectResetWrap(
  preferences: PreferencesStore,
  email: string,
  wrap: RecoveryWrapSchema,
) {
  const key = signUpKitKey(normalizeEmail(email));
  const remembered = preferences.get(key);
  if (!remembered || remembered === NOT_THE_ACCOUNTS) return;
  preferences.set(key, `${remembered} ${recoveryWrapFingerprint(wrap)}`);
}

export function forgetSignUpKit(preferences: PreferencesStore, email: string) {
  preferences.remove(signUpKitKey(normalizeEmail(email)));
}

/**
 * After a login to `email` that returned `wrap`: forgets the kit if it is the account's, else keeps
 * only that it isn't, until the user was told (`useSignUpKitNotice`).
 */
export function compareSignUpKit(
  preferences: PreferencesStore,
  email: string | null | undefined,
  wrap: RecoveryWrapSchema,
) {
  if (!email) return;
  const key = signUpKitKey(normalizeEmail(email));
  const remembered = preferences.get(key);
  if (!remembered) return;
  if (remembered.split(" ").includes(recoveryWrapFingerprint(wrap))) preferences.remove(key);
  else preferences.set(key, NOT_THE_ACCOUNTS);
}

/** A sign-in found that the kit saved at the last sign-up isn't the account's. */
export function isSignUpKitUnused(preferences: PreferencesStore, email: string): boolean {
  return preferences.get(signUpKitKey(normalizeEmail(email))) === NOT_THE_ACCOUNTS;
}
