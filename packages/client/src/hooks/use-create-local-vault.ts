import { wipe } from "@repo/crypto";
import type { SealedVaultKit, VaultKit } from "@repo/schema";
import { logError } from "@repo/util";
import { useContext, useEffect, useRef, useState } from "react";
import { generateLocalVault, type NewLocalVault } from "../account/create-local-vault";
import { sealOwnKit } from "../account/pending-link";
import { SessionContext } from "../providers/SessionProvider";
import { StoredVaultNotOpenedError, useStore } from "../providers/StoreProvider";
import { persistSession } from "../util/persist-session";

/**
 * - `failed`: the key derivation failed (nothing was created)
 * - `save_failed`: the local write failed (nothing was created; its recovery key opens nothing)
 * - `unlock_failed`: the vault was stored, but opening it afterwards failed;
 *   it unlocks with the password as usual
 */
export type CreateLocalVaultError = "failed" | "save_failed" | "unlock_failed";

/**
 * `finishLocalVault`'s end: `unsaved` (nothing to write, or the write failed), `unopened`
 * (written, still locked) or `opened`.
 */
export type FinishLocalVaultOutcome = "unsaved" | "unopened" | "opened";

/** The vault to write once its key is saved; the account key is wiped if that never comes. */
type PendingVault = Omit<NewLocalVault, "recoveryKey"> & {
  name?: string;
  demo?: boolean;
  vaultKit?: SealedVaultKit;
};

/**
 * Create a vault on this device, with no server and no account (ADR 0001 D2,
 * `local` profile), as a new profile next to any others. Two steps, so nothing
 * is written under a recovery key nobody has seen (ADR 0008 rule 2):
 *
 * 1. `createLocalVault(password)` generates the keyring and resolves the
 *    recovery key, to be shown once (it never leaves the device).
 * 2. `finishLocalVault()`, once the user has saved it, stores the vault and
 *    unlocks it with the account key still in memory: no second Argon2 derivation.
 */
export function useCreateLocalVault() {
  const [createError, setCreateError] = useState<CreateLocalVaultError>();
  const { unlockWithAccountKey } = useContext(SessionContext);
  const store = useStore();
  const pending = useRef<PendingVault | undefined>(undefined);

  // Leaving before the finish (closing the page) must not leave the key behind.
  useEffect(() => () => dropPending(pending), []);

  /**
   * `name` tells this vault apart from other profiles on the device (optional);
   * `demo` marks a demo vault (never linked); `kit`: what its emergency kit says, stored sealed.
   */
  async function createLocalVault(
    password: string,
    name?: string,
    { demo, kit }: { demo?: boolean; kit?: VaultKit } = {},
  ): Promise<Uint8Array | undefined> {
    setCreateError(undefined);

    try {
      const { recoveryKey, ...vault } = await generateLocalVault(password);
      dropPending(pending);
      const vaultKit = kit && sealOwnKit(vault.accountKey, kit);
      pending.current = { ...vault, name, demo, vaultKit };
      return recoveryKey;
    } catch (e) {
      logError("Local vault key generation failed", e);
      setCreateError("failed");
      return;
    }
  }

  /** Store and unlock the vault made by `createLocalVault`. */
  async function finishLocalVault(): Promise<FinishLocalVaultOutcome> {
    // Taken at once: leaving during the write must not wipe the key under it.
    const next = pending.current;
    pending.current = undefined;
    if (!next) return "unsaved";
    const { accountKey, material, recovery, vaults, profile, name, demo, vaultKit } = next;

    try {
      await store.createLocalVault(material, recovery, vaults, profile, name, demo, vaultKit);
    } catch (e) {
      logError("Storing the local vault failed", e);
      wipe(accountKey);
      const stored = e instanceof StoredVaultNotOpenedError;
      setCreateError(stored ? "unlock_failed" : "save_failed");
      return stored ? "unopened" : "unsaved";
    }

    try {
      // Takes over the account key buffer.
      unlockWithAccountKey("local", accountKey, vaults, material.userKeyPair);
    } catch (e) {
      logError("Unlocking the new local vault failed", e);
      wipe(accountKey);
      setCreateError("unlock_failed");
      return "unopened";
    }
    await persistSession(profile.profileId);
    return "opened";
  }

  return { createLocalVault, finishLocalVault, createError };
}

function dropPending(pending: { current: PendingVault | undefined }) {
  if (pending.current) wipe(pending.current.accountKey);
  pending.current = undefined;
}
