import { generateSecretKey, normalizeEmail, type SecretKey, wipe } from "@repo/crypto";
import { useCallback, useEffect, useRef } from "react";
import { useStore } from "../providers/StoreProvider";
import { accountProfileEntry } from "./use-recovery";

/** What a recovery offers for the secret key (ADR 0008 D7). */
export type RecoverySecretKeyChoice = "new" | "none" | "keep";

/** Preselected as at registration: the device's key when it stores one, else a new one. */
export function defaultRecoverySecretKeyChoice(stored: boolean): RecoverySecretKeyChoice {
  return stored ? "keep" : "new";
}

type Held = { owner: string; choice: RecoverySecretKeyChoice; key: SecretKey | null };

/**
 * The secret key a recovery gives the account, drawn before its kit is shown (ADR 0008 rule 2).
 * Held until `discard` or unmount, so the sign-in after the reset still has it.
 */
export function useRecoverySecretKey() {
  const store = useStore();
  const held = useRef<Held>(undefined);

  const discard = useCallback(() => {
    if (held.current?.key) wipe(held.current.key);
    held.current = undefined;
  }, []);
  useEffect(() => discard, [discard]);

  /**
   * The key for `choice` on `owner`'s account (`null`: none), not the caller's to wipe. A retry
   * with the same account and choice gets the same key, as it reuses the saved kit; `changed`
   * says it isn't the one held before, so a new kit is due. Throws when "keep" finds no stored key.
   */
  async function take(
    owner: string,
    choice: RecoverySecretKeyChoice,
  ): Promise<{ key: SecretKey | null; changed: boolean }> {
    const account = normalizeEmail(owner);
    const current = held.current;
    if (current?.owner === account && current.choice === choice)
      return { key: current.key, changed: false };
    const key = await keyFor(account, choice);
    discard();
    held.current = { owner: account, choice, key };
    return { key, changed: true };
  }

  async function keyFor(account: string, choice: RecoverySecretKeyChoice) {
    if (choice === "none") return null;
    if (choice === "new") return generateSecretKey();
    const entry = accountProfileEntry(store.profiles, account);
    const stored = entry ? await store.loadSecretKey(entry.profileId) : null;
    if (!stored) throw new Error("This device stores no secret key for the account");
    return stored;
  }

  return { take, discard };
}
