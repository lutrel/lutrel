import { deriveOpaquePassword, normalizeEmail, wipe, wrapAccountKeyForServer } from "@repo/crypto";
import type { ProfileEntry } from "@repo/store";
import { logError } from "@repo/util";
import { useCallback, useContext, useState } from "react";
import { LoginThrottledError } from "../login";
import { SessionContext } from "../providers/SessionProvider";
import { useStore } from "../providers/StoreProvider";
import {
  checkLocalRecoveryKey,
  finishPendingRecovery,
  parseRecoveryKey,
  RecoveryFailedError,
  RecoveryKeyInvalidError,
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
 */
export type RecoveryError = "invalid_key" | "failed" | "wrong_key" | "throttled" | "offline";

export const RECOVERY_ERROR_MESSAGES: Record<RecoveryError, string> = {
  invalid_key: "That doesn't look like a recovery key. Paste it exactly as it was shown.",
  failed: "Recovery failed. Check the email and recovery key and try again.",
  wrong_key: "That recovery key doesn't open this vault. Check it and try again.",
  throttled: "Too many attempts. Please wait and try again.",
  offline:
    "This device can't reset this account's password on its own. Try again once you're online.",
};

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

export function useRecovery() {
  const trpc = useTRPCClient();
  const store = useStore();
  const { networkOffline } = useContext(SessionContext);
  const [recoveryError, setRecoveryError] = useState<RecoveryError | undefined>();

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

  const clearRecoveryError = useCallback(() => setRecoveryError(undefined), []);

  /**
   * On this device first when it has the account's recovery wrap, else through the server; see
   * docs/architecture/auth.md (Recovery).
   *
   * @returns the new recovery key (show once, then wipe), or undefined on failure
   */
  async function recover(
    email: string,
    recoveryKey: string,
    newPassword: string,
  ): Promise<Uint8Array | undefined> {
    setRecoveryError(undefined);
    const onDevice = await recoverOnDevice(email, recoveryKey, newPassword);
    if (onDevice !== "server") return onDevice;
    if (networkOffline) {
      setRecoveryError("offline");
      return;
    }
    let newRecoveryKey: Uint8Array;
    try {
      newRecoveryKey = await recoverAccount(trpc, email, recoveryKey, newPassword);
    } catch (err) {
      if (err instanceof RecoveryKeyInvalidError) setRecoveryError("invalid_key");
      else if (err instanceof LoginThrottledError) setRecoveryError("throttled");
      else if (err instanceof RecoveryFailedError) setRecoveryError("failed");
      else throw err;
      return;
    }

    // The stale profile goes unless it holds unsent changes (docs/architecture/auth.md, Recovery).
    // Recovery is a locked-screen flow, so removing it never needs a lock.
    const stale = store.profiles.find(
      (p) => p.mode === "linked" && p.email === normalizeEmail(email),
    );
    if (stale) {
      if ((await store.countPendingChanges(stale.profileId)) > 0)
        await store.forgetQuickUnlock(stale.profileId);
      else await store.removeProfile(stale.profileId);
    }

    return newRecoveryKey;
  }

  /**
   * `recover`'s reset on the device: the new key, undefined on failure, or
   * "server" when the device can't do it.
   */
  async function recoverOnDevice(
    email: string,
    recoveryKey: string,
    newPassword: string,
  ): Promise<Uint8Array | undefined | "server"> {
    const opened = await recoverWithDeviceWrap(email, recoveryKey, newPassword);
    if (!opened || opened === "server") return opened;
    const { profileId, recovered } = opened;

    // Online, the server learns of it before the device does: a cached wrap
    // the key still opens may be stale (recovered elsewhere since).
    let sent: Awaited<ReturnType<typeof sendNow>> = "unreachable";
    try {
      if (!networkOffline) sent = await sendNow(email, newPassword, recovered);
    } finally {
      wipe(recovered.accountKey);
    }
    if (sent === "refused" || sent === "throttled") {
      wipe(recovered.recoveryKey);
      setRecoveryError(sent === "refused" ? "failed" : "throttled");
      return;
    }

    return await keepRecovered(profileId, recovered.recoveryKey, async () => {
      await store.saveLinkedRecovery(
        profileId,
        recovered.material,
        recovered.recoveryWrap,
        recovered.pending,
      );
      if (sent === "done") await store.clearPendingRecovery(profileId);
    });
  }

  /** The reset with the account's recovery wrap on this device; "server" without one. */
  async function recoverWithDeviceWrap(
    email: string,
    recoveryKey: string,
    newPassword: string,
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
      );
      return { profileId: active.entry.profileId, recovered };
    } catch (err) {
      if (err instanceof RecoveryFailedError && !networkOffline) return "server";
      setRecoveryError(keyCheckError(err, "Resetting the password on this device failed"));
      return undefined;
    }
  }

  /**
   * Stores a reset's key material (`save`) and drops the quick unlock, which holds the old
   * password. The new recovery key, or undefined (wiped) when storing failed.
   */
  async function keepRecovered(
    profileId: string,
    recoveryKey: Uint8Array,
    save: () => Promise<void>,
  ): Promise<Uint8Array | undefined> {
    try {
      await save();
    } catch (err) {
      logError("Storing the recovered key material failed", err);
      wipe(recoveryKey);
      setRecoveryError("failed");
      return undefined;
    }
    try {
      await store.forgetQuickUnlock(profileId);
    } catch (err) {
      logError("Removing the biometric unlock failed", err);
    }
    return recoveryKey;
  }

  async function sendNow(
    email: string,
    newPassword: string,
    { serverRecovery, accountKey }: LinkedRecovery,
  ): Promise<"done" | "refused" | "throttled" | "unreachable"> {
    const opaquePassword = await deriveOpaquePassword(newPassword, email);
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
   * @returns the new recovery key (show once, then wipe), or undefined on failure
   */
  async function recoverLocal(
    recoveryKey: string,
    newPassword: string,
  ): Promise<Uint8Array | undefined> {
    setRecoveryError(undefined);
    const active = store.current();
    const material = active?.accountKeyMaterial;
    if (!active || active.profile?.mode !== "local" || !material) {
      setRecoveryError("failed");
      return;
    }

    let recovered: Awaited<ReturnType<typeof recoverLocalVault>>;
    try {
      const [recovery, vaults] = await Promise.all([
        active.vault.getRecoveryKeyMaterial(),
        active.vault.getVaults(),
      ]);
      if (!recovery) throw new Error("The local vault has no recovery wrap");
      recovered = await recoverLocalVault(material, recovery, vaults, recoveryKey, newPassword);
    } catch (err) {
      setRecoveryError(keyCheckError(err, "Local recovery failed"));
      return;
    }

    // Should storing fail, nothing changed: the old recovery key still works.
    const { profileId } = active.entry;
    return await keepRecovered(profileId, recovered.recoveryKey, () =>
      store.saveLocalKeyMaterial(profileId, recovered.material, recovered.recovery),
    );
  }

  return { checkRecoveryKey, recover, recoverLocal, recoveryError, clearRecoveryError };
}
