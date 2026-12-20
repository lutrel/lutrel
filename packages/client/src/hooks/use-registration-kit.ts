import { generateSecretKey, normalizeEmail, type SecretKey, wipe } from "@repo/crypto";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRecoveryKeyFirst } from "./use-recovery-key-first";

/** What the kit dialog says before a registration commits its keys (ADR 0008 rule 2). */
export function registrationKitDescription(hasSecretKey: boolean): string {
  return hasSecretKey
    ? "Save these keys before your account is created. You need the secret key with your password to sign in on a new device, and the recovery key if you forget your password. Neither is ever sent to the server."
    : "Save this recovery key before your account is created. It is the only way to recover your vault if you forget your password. It is never sent to the server.";
}

type Held = { account: string; secretKey: SecretKey | null };

/**
 * A registration's kit (ADR 0008 D4, D6): a new recovery key and, when chosen, a new secret key,
 * saved before the first request (rule 2). A retry for the same account and choice reuses the
 * saved kit; `keepHeld` reuses it whatever the choice, as an unanswered attempt may have committed it.
 */
export function useRegistrationKit() {
  const keyFirst = useRecoveryKeyFirst();
  const { discard: discardRecoveryKey } = keyFirst;
  const held = useRef<Held>(undefined);
  const [heldFor, setHeldFor] = useState<{ account: string; withSecretKey: boolean }>();
  const [shownSecretKey, setShownSecretKey] = useState<SecretKey | null>(null);

  const discard = useCallback(() => {
    discardRecoveryKey();
    if (held.current?.secretKey) wipe(held.current.secretKey);
    held.current = undefined;
    setHeldFor(undefined);
    setShownSecretKey(null);
  }, [discardRecoveryKey]);
  useEffect(() => discard, [discard]);

  /**
   * Runs `commit` once the kit is saved, with keys not the caller's to wipe; true when the kit has
   * to be shown first.
   */
  function withSavedKit(
    owner: string,
    withSecretKey: boolean,
    keepHeld: boolean,
    commit: (recoveryKey: Uint8Array, secretKey: SecretKey | null) => void,
  ): boolean {
    const account = normalizeEmail(owner);
    const current = held.current;
    const reuse =
      current?.account === account && (keepHeld || (current.secretKey !== null) === withSecretKey);
    if (!reuse) {
      // A kit without the new secret key, or with another one, would be incomplete: a new one.
      discard();
      held.current = { account, secretKey: withSecretKey ? generateSecretKey() : null };
      setHeldFor({ account, withSecretKey });
    }
    const { secretKey } = held.current as Held;
    const show = keyFirst.withSavedKey(owner, (recoveryKey) => commit(recoveryKey, secretKey));
    if (show) setShownSecretKey(secretKey);
    return show;
  }

  return {
    /** The kit's recovery key while it is shown; the dialog wipes it. */
    recoveryKey: keyFirst.shown,
    /** The kit's secret key while it is shown; held here, not the dialog's to wipe. */
    secretKey: shownSecretKey,
    withSavedKit,
    onSaved: () => {
      setShownSecretKey(null);
      keyFirst.onSaved();
    },
    /** Whether the kit held for `owner` has a secret key; undefined when none is held for it. */
    heldChoice: (owner: string) =>
      heldFor?.account === normalizeEmail(owner) ? heldFor.withSecretKey : undefined,
    discard,
  };
}
