import {
  deriveOpaquePassword,
  normalizeEmail,
  type SecretKey,
  wipe,
  wrapAccountKeyForServer,
} from "@repo/crypto";
import type { RecoveryWrapSchema } from "@repo/schema";
import type { ProfileEntry } from "@repo/store";
import { logError } from "@repo/util";
import { useCallback, useContext, useRef, useState } from "react";
import { chosenSecretKey } from "../account/secret-key";
import { expectResetWrap } from "../account/sign-up-kit";
import { LoginThrottledError } from "../login";
import { usePreferences } from "../providers/PreferencesProvider";
import { SessionContext } from "../providers/SessionProvider";
import { useStore } from "../providers/StoreProvider";
import {
  checkLocalRecoveryKey,
  finishPendingRecovery,
  parseRecoveryKey,
  RecoveryFailedError,
  RecoveryKeyInvalidError,
  RecoveryUnconfirmedError,
  recoverAccount,
  recoverLinkedVault,
  recoverLocalVault,
} from "../recover";
import { useTRPCClient } from "../util/trpc";

/**
 * - `invalid_key`: not a well-formed recovery key
 * - `failed`: wrong email or recovery key, or the server failed
 * - `wrong_key`: the recovery key doesn't open the recovery wrap on this device
 * - `throttled`: too many attempts, retry later
 * - `offline`: the account has no recovery wrap on this device, so its
 *   recovery needs the server (ADR 0001 D10 amended)
 * - `unconfirmed`: the server's answer didn't arrive, so the reset may or may not have gone through
 * - `not_stored`: the server took the reset, but the device couldn't store it
 */
export type RecoveryError =
  | "invalid_key"
  | "failed"
  | "wrong_key"
  | "throttled"
  | "offline"
  | "unconfirmed"
  | "not_stored";

export const RECOVERY_ERROR_MESSAGES: Record<RecoveryError, string> = {
  invalid_key: "That doesn't look like a recovery key. Paste it exactly as it was shown.",
  failed: "Recovery failed. Check the email and recovery key and try again.",
  wrong_key: "That recovery key doesn't open this vault. Check it and try again.",
  throttled: "Too many attempts. Please wait and try again.",
  offline:
    "This device can't reset this account's password on its own. Try again once you're online.",
  unconfirmed:
    "We couldn't tell whether the reset went through. Try logging in with your new password. If that works, the new recovery key you saved is the one that holds; if not, your old password and recovery key still do. Keep both keys until then.",
  not_stored:
    "Your account was reset, but this device couldn't store it. Log in with your new password. The new recovery key you saved is the one that holds now.",
};

/** After a refused reset, what the key saved beforehand is worth. */
export const UNUSED_RECOVERY_KEY_NOTE =
  "The new recovery key you saved isn't in use: your old one still holds.";

/** The linked profile of an account on this device, by email. */
export function accountProfileEntry(profiles: readonly ProfileEntry[], email: string) {
  return profiles.find((p) => p.mode === "linked" && p.email === normalizeEmail(email));
}

/** An account's reset while offline, when its profile is on this device (web + mobile). */
export const RECOVERY_OFFLINE_NOTE =
  "The new password works on this device right away. Your account switches to it once you're online.";

type LinkedRecovery = Awaited<ReturnType<typeof recoverLinkedVault>>;

/** A recovery key the device checked: malformed, or not the wrap's; anything else is logged. */
function keyCheckError(err: unknown, what: string): RecoveryError {
  if (err instanceof RecoveryKeyInvalidError) return "invalid_key";
  if (err instanceof RecoveryFailedError) return "wrong_key";
  logError(what, err);
  return "failed";
}

type MayHold = { account: string; taken: boolean };

/** Whether the keys saved for `account` may hold after `error`; `taken`: the server took them. */
function nextMayHold(prev: MayHold | undefined, error: RecoveryError, account: string | undefined) {
  if (account === undefined || (error !== "unconfirmed" && error !== "not_stored")) return prev;
  const taken = prev?.account === account && prev.taken;
  return { account, taken: taken || error === "not_stored" };
}

/** A refusal once the saved keys may hold says what the attempt that may have committed them said. */
function shownError(error: RecoveryError, held: MayHold | undefined): RecoveryError {
  if (!held || error !== "failed") return error;
  return held.taken ? "not_stored" : "unconfirmed";
}

/** `run` with its own copy, taken before the first await: an unmounting screen wipes `key`. */
async function withKeyCopy<T>(key: Uint8Array, run: (copy: Uint8Array) => Promise<T>): Promise<T> {
  const copy = key.slice();
  try {
    return await run(copy);
  } finally {
    wipe(copy);
  }
}

export function useRecovery() {
  const trpc = useTRPCClient();
  const store = useStore();
  const preferences = usePreferences();
  const { networkOffline } = useContext(SessionContext);
  const [failure, setFailure] = useState<{ error: RecoveryError; unusedKey?: boolean }>();
  // Once an attempt may have committed the saved keys, a later refusal doesn't say the old key
  // still holds, and the screen keeps those keys (`savedKeysMayHold`).
  const mayHold = useRef<MayHold>(undefined);
  const [mayHoldFor, setMayHoldFor] = useState<string>();

  const setRecoveryError = (error: RecoveryError | undefined) => setFailure(error && { error });

  /** A reset that failed after the new key was saved. */
  function failReset(error: RecoveryError, email?: string) {
    const account = email === undefined ? undefined : normalizeEmail(email);
    const next = nextMayHold(mayHold.current, error, account);
    if (next !== mayHold.current) {
      mayHold.current = next;
      setMayHoldFor(next?.account);
    }
    const held = account !== undefined && next?.account === account ? next : undefined;
    const shown = shownError(error, held);
    setFailure({ error: shown, unusedKey: !held && shown !== "not_stored" });
  }

  /** Whether a reset for `email` may have committed its saved keys; no later answer undoes it. */
  const savedKeysMayHold = (email: string) => mayHoldFor === normalizeEmail(email);

  // A screen that stays mounted (mobile's sheet) starts the next reset clean.
  function settleSavedKeys() {
    mayHold.current = undefined;
    setMayHoldFor(undefined);
  }

  const recoveryError = failure?.error;
  const recoveryErrorMessage =
    failure &&
    [RECOVERY_ERROR_MESSAGES[failure.error], failure.unusedKey && UNUSED_RECOVERY_KEY_NOTE]
      .filter(Boolean)
      .join(" ");

  /**
   * The recovery key on its own, before the new password: its format, and
   * whether it opens the recovery wrap on this device (the active `local`
   * profile's, or with `email` the account's cached one). An account's key the
   * device can't check (no wrap, or one the key doesn't open while online: it
   * may have changed on another device) is left to the server (`recover`).
   */
  async function checkRecoveryKey(recoveryKey: string, email?: string): Promise<boolean> {
    setRecoveryError(undefined);
    try {
      return email === undefined
        ? await checkActiveProfileKey(recoveryKey)
        : await checkAccountKey(recoveryKey, email);
    } catch (err) {
      setRecoveryError(keyCheckError(err, "Checking the recovery key failed"));
      return false;
    }
  }

  async function checkActiveProfileKey(recoveryKey: string): Promise<boolean> {
    const recovery = await store.current()?.vault.getRecoveryKeyMaterial();
    if (!recovery) throw new Error("The local vault has no recovery wrap");
    await checkLocalRecoveryKey(recovery, recoveryKey);
    return true;
  }

  async function checkAccountKey(recoveryKey: string, email: string): Promise<boolean> {
    wipe(parseRecoveryKey(recoveryKey));
    const wrap = await accountRecoveryWrap(email);
    if (!wrap) {
      if (!networkOffline) return true;
      setRecoveryError("offline");
      return false;
    }
    try {
      await checkLocalRecoveryKey(wrap, recoveryKey);
    } catch (err) {
      if (!(err instanceof RecoveryFailedError) || networkOffline) throw err;
    }
    return true;
  }

  /** The linked profile of `email` on this device, opened (recovery is a locked-screen flow). */
  async function accountProfile(email: string) {
    const entry = accountProfileEntry(store.profiles, email);
    return entry ? await store.selectProfile(entry.profileId) : null;
  }

  async function accountRecoveryWrap(email: string) {
    return (await (await accountProfile(email))?.vault.getRecoveryWrap()) ?? null;
  }

  const clearRecoveryError = useCallback(() => setFailure(undefined), []);

  /**
   * On this device first when it has the account's recovery wrap, else through the server; see
   * docs/architecture/auth.md (Recovery).
   *
   * @param newKey saved by the user before this call (ADR 0008 rule 2); the caller's to wipe
   * @param secretKey the account's from now on (ADR 0008 D7; `null`: none), the caller's to wipe;
   *   absent, the one this device stores for the account (none without a profile)
   * @returns whether the password was reset
   */
  async function recover(
    email: string,
    recoveryKey: string,
    newPassword: string,
    newKey: Uint8Array,
    secretKey?: SecretKey | null,
  ): Promise<boolean> {
    return await withKeyCopy(newKey, async (key) => {
      const entry = accountProfileEntry(store.profiles, email);
      // Copied before the first await, like `newKey`.
      const chosen = entry
        ? await chosenSecretKey(store, entry.profileId, secretKey)
        : (secretKey?.slice() ?? null);
      try {
        const done = await resetAccount(email, recoveryKey, newPassword, key, chosen ?? undefined);
        if (done) settleSavedKeys();
        return done;
      } finally {
        if (chosen) wipe(chosen);
      }
    });
  }

  function rememberResetWrap(email: string, wrap: RecoveryWrapSchema) {
    try {
      expectResetWrap(preferences, email, wrap);
    } catch (err) {
      logError("Remembering the reset's recovery wrap failed", err);
    }
  }

  async function resetAccount(
    email: string,
    recoveryKey: string,
    newPassword: string,
    newKey: Uint8Array,
    secretKey: SecretKey | undefined,
  ): Promise<boolean> {
    setFailure(undefined);
    const onDevice = await recoverOnDevice(email, recoveryKey, newPassword, newKey, secretKey);
    if (onDevice !== "server") return onDevice;
    if (networkOffline) {
      failReset("offline", email);
      return false;
    }
    try {
      await recoverAccount(trpc, email, recoveryKey, newPassword, newKey, secretKey, (wrap) =>
        rememberResetWrap(email, wrap),
      );
    } catch (err) {
      if (err instanceof RecoveryKeyInvalidError) failReset("invalid_key", email);
      else if (err instanceof LoginThrottledError) failReset("throttled", email);
      else if (err instanceof RecoveryFailedError) failReset("failed", email);
      else if (err instanceof RecoveryUnconfirmedError) failReset("unconfirmed", email);
      else throw err;
      return false;
    }

    try {
      await dropStaleProfile(email);
    } catch (err) {
      // The reset is done: the next login replaces the stale wrap.
      logError("Removing the stale profile failed", err);
    }
    return true;
  }

  // The stale profile goes unless it holds unsent changes (docs/architecture/auth.md, Recovery).
  // Recovery is a locked-screen flow, so removing it never needs a lock.
  async function dropStaleProfile(email: string) {
    const stale = store.profiles.find(
      (p) => p.mode === "linked" && p.email === normalizeEmail(email),
    );
    if (stale) {
      if ((await store.countPendingChanges(stale.profileId)) > 0)
        await store.forgetQuickUnlock(stale.profileId);
      else await store.removeProfile(stale.profileId);
    }
  }

  /**
   * `recover`'s reset on the device: whether it went through, or "server" when the device can't
   * do it.
   */
  async function recoverOnDevice(
    email: string,
    recoveryKey: string,
    newPassword: string,
    newKey: Uint8Array,
    secretKey: SecretKey | undefined,
  ): Promise<boolean | "server"> {
    const opened = await recoverWithDeviceWrap(email, recoveryKey, newPassword, newKey, secretKey);
    if (opened === "server") return opened;
    if (!opened) return false;
    const { profileId, recovered } = opened;
    rememberResetWrap(email, recovered.recoveryWrap);

    // Online, the server learns of it before the device does: a cached wrap
    // the key still opens may be stale (recovered elsewhere since).
    let sent: Awaited<ReturnType<typeof sendNow>> = "unreachable";
    try {
      if (!networkOffline) sent = await sendNow(email, newPassword, secretKey, recovered);
    } finally {
      wipe(recovered.accountKey);
    }
    if (sent === "refused" || sent === "throttled") {
      failReset(sent === "refused" ? "failed" : "throttled", email);
      return false;
    }

    // What a failed write leaves: the server's part is taken, unknown, or never sent.
    const unstored =
      sent === "done" ? "not_stored" : networkOffline ? "failed" : ("unconfirmed" as const);
    const save = async () => {
      await store.saveLinkedRecovery(
        profileId,
        recovered.material,
        recovered.recoveryWrap,
        recovered.pending,
      );
      if (sent === "done") await store.clearPendingRecovery(profileId);
    };
    return await keepRecovered(profileId, unstored, save, email);
  }

  /**
   * The reset with the account's recovery wrap on this device, its pending part sealing
   * `secretKey` (ADR 0008 D7); "server" without one.
   */
  async function recoverWithDeviceWrap(
    email: string,
    recoveryKey: string,
    newPassword: string,
    newKey: Uint8Array,
    secretKey: SecretKey | undefined,
  ): Promise<{ profileId: string; recovered: LinkedRecovery } | undefined | "server"> {
    try {
      const active = await accountProfile(email);
      const material = active?.accountKeyMaterial;
      if (!active || !material) return "server";
      const [wrap, vaults, earlier] = await Promise.all([
        active.vault.getRecoveryWrap(),
        active.vault.getVaults(),
        active.vault.getPendingRecovery(),
      ]);
      if (!wrap) return "server";
      const recovered = await recoverLinkedVault(
        material,
        wrap,
        vaults,
        earlier,
        recoveryKey,
        newPassword,
        newKey,
        secretKey ?? null,
      );
      return { profileId: active.entry.profileId, recovered };
    } catch (err) {
      if (err instanceof RecoveryFailedError && !networkOffline) return "server";
      failReset(keyCheckError(err, "Resetting the password on this device failed"), email);
      return undefined;
    }
  }

  /**
   * Stores a reset's key material (`save`) and drops the quick unlock, which holds the old
   * password. False when storing failed, reported as `unstored`.
   */
  async function keepRecovered(
    profileId: string,
    unstored: RecoveryError,
    save: () => Promise<void>,
    email?: string,
  ): Promise<boolean> {
    try {
      await save();
    } catch (err) {
      logError("Storing the recovered key material failed", err);
      failReset(unstored, email);
      return false;
    }
    try {
      await store.forgetQuickUnlock(profileId);
    } catch (err) {
      logError("Removing the biometric unlock failed", err);
    }
    return true;
  }

  async function sendNow(
    email: string,
    newPassword: string,
    secretKey: SecretKey | undefined,
    { serverRecovery, accountKey }: LinkedRecovery,
  ): Promise<"done" | "refused" | "throttled" | "unreachable"> {
    const opaquePassword = await deriveOpaquePassword(newPassword, email, secretKey);
    try {
      await finishPendingRecovery(trpc, email, opaquePassword, serverRecovery, (exportKey) =>
        wrapAccountKeyForServer(exportKey, accountKey),
      );
      return "done";
    } catch (err) {
      if (err instanceof RecoveryFailedError) return "refused";
      if (err instanceof LoginThrottledError) return "throttled";
      return "unreachable";
    } finally {
      wipe(opaquePassword);
    }
  }

  /**
   * Reset the master password of the active `local` profile with its recovery
   * key, on the device only (ADR 0001 D10): same account key, new password
   * wrap, new recovery key. Biometric unlock goes (it holds the old password):
   * afterwards only the new password opens the vault.
   *
   * @param newKey saved by the user before this call (ADR 0008 rule 2); the caller's to wipe
   * @returns whether the password was reset
   */
  async function recoverLocal(
    recoveryKey: string,
    newPassword: string,
    newKey: Uint8Array,
  ): Promise<boolean> {
    return await withKeyCopy(newKey, (key) => resetLocal(recoveryKey, newPassword, key));
  }

  async function resetLocal(
    recoveryKey: string,
    newPassword: string,
    newKey: Uint8Array,
  ): Promise<boolean> {
    setFailure(undefined);
    const active = store.current();
    const material = active?.accountKeyMaterial;
    if (!active || active.profile?.mode !== "local" || !material) {
      failReset("failed");
      return false;
    }

    let recovered: Awaited<ReturnType<typeof recoverLocalVault>>;
    try {
      const [recovery, vaults] = await Promise.all([
        active.vault.getRecoveryKeyMaterial(),
        active.vault.getVaults(),
      ]);
      if (!recovery) throw new Error("The local vault has no recovery wrap");
      recovered = await recoverLocalVault(
        material,
        recovery,
        vaults,
        recoveryKey,
        newPassword,
        newKey,
      );
    } catch (err) {
      failReset(keyCheckError(err, "Local recovery failed"));
      return false;
    }

    // Should storing fail, nothing changed: the old recovery key still works.
    const { profileId } = active.entry;
    return await keepRecovered(profileId, "failed", () =>
      store.saveLocalKeyMaterial(profileId, recovered.material, recovered.recovery),
    );
  }

  return {
    checkRecoveryKey,
    recover,
    recoverLocal,
    recoveryError,
    recoveryErrorMessage,
    clearRecoveryError,
    savedKeysMayHold,
  };
}
