import { normalizeEmail, type SecretKey, wipe } from "@repo/crypto";
import type { VaultUnlockInfo } from "@repo/schema";
import type { ProfileEntry } from "@repo/store";
import type { SecondFactorPrompt } from "../login";
import { timed } from "../util/perf";

/** What `useStore`, `useUnlock` and `useLogin` hand the sign-in. */
export type AccountSignInSteps = {
  profiles: readonly ProfileEntry[];
  unlockByEmail: (
    email: string,
    password: string,
    prompt?: SecondFactorPrompt,
    secretKey?: SecretKey | null,
  ) => Promise<boolean | undefined>;
  loginUser: (
    email: string,
    password: string,
    prompt?: SecondFactorPrompt,
    secretKey?: SecretKey | null,
  ) => Promise<VaultUnlockInfo | undefined>;
  unlock: (info: VaultUnlockInfo, secretKey?: SecretKey | null) => Promise<boolean>;
};

/**
 * Email + password of an account (ADR 0001 D2): a profile on this device
 * unlocks as if picked, without the server; any other account logs in and
 * adds its profile. `onOpening(true)` comes right before a vault is about to
 * open, `onOpening(false)` when the device's copy didn't. Resolves whether a
 * vault opened.
 *
 * `secretKey` (ADR 0008 D4): what the form shows. Absent, a profile here uses its stored key and a
 * new one none; `null` signs in without one. A checked login stores the key it used.
 */
export async function signInToAccount(
  { profiles, unlockByEmail, loginUser, unlock }: AccountSignInSteps,
  email: string,
  password: string,
  prompt?: SecondFactorPrompt,
  onOpening?: (opening: boolean) => void,
  secretKey?: SecretKey | null,
): Promise<boolean> {
  // A copy: it is used after awaits, and a caller unmounting wipes its own.
  const key = secretKey?.slice() ?? secretKey;
  try {
    const onDevice = profiles.some((p) => p.mode === "linked" && p.email === normalizeEmail(email));
    if (onDevice) onOpening?.(true);
    const unlocked = await timed("total unlock time", () =>
      unlockByEmail(email, password, prompt, key),
    );
    if (unlocked !== undefined) {
      if (!unlocked && onDevice) onOpening?.(false);
      return unlocked;
    }

    const unlockInfo = await timed("total login time", () =>
      loginUser(email, password, prompt, key),
    );
    if (!unlockInfo) return false;
    onOpening?.(true);
    // No profile here had the email, so the login used the key given or none.
    return await timed("total unlock time", () => unlock(unlockInfo, key ?? null));
  } finally {
    if (key) wipe(key);
  }
}
