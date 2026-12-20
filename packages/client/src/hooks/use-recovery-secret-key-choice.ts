import { normalizeEmail } from "@repo/crypto";
import { useState } from "react";
import {
  defaultRecoverySecretKeyChoice,
  type RecoverySecretKeyChoice,
} from "./use-recovery-secret-key";

/** In the order a reset offers them (web + mobile). */
const OPTIONS: { value: RecoverySecretKeyChoice; label: string; hint: string }[] = [
  {
    value: "keep",
    label: "Keep this device's secret key",
    hint: "Your account goes on using the key this device has.",
  },
  {
    value: "new",
    label: "New secret key",
    hint: "Needed with your password to sign in on a new device.",
  },
  { value: "none", label: "No secret key", hint: "Your password alone signs you in." },
];

export const RECOVERY_SECRET_KEY_LOCKED_NOTE =
  "Kept from your last attempt, which may have gone through with the keys you saved.";

export const STORED_SECRET_KEY_UNREADABLE =
  "This device's secret key couldn't be read. Choose another option.";

/** What the kit dialog says before a reset commits the keys (ADR 0008 rule 2). */
export function recoveryKitDescription(local: boolean, hasSecretKey: boolean): string {
  const until =
    "replaces your old one once the reset goes through, so keep the old one until then.";
  if (local)
    return `Save this new recovery key before your password is reset. It ${until} It never leaves this device.`;
  if (hasSecretKey)
    return `Save these keys before your password is reset. The recovery key ${until} Neither is ever sent to the server.`;
  return `Save this new recovery key before your password is reset. It ${until} It is never sent to the server.`;
}

type Held = { account: string; choice: RecoverySecretKeyChoice };

/** The held choice, else the one picked for this account while it's offered, else the default. */
function currentChoice(
  account: string,
  stored: boolean,
  picked: Held | undefined,
  held: Held | undefined,
): RecoverySecretKeyChoice {
  if (held?.account === account) return held.choice;
  if (picked?.account === account && (stored || picked.choice !== "keep")) return picked.choice;
  return defaultRecoverySecretKeyChoice(stored);
}

/**
 * The secret key choice of an account's reset (ADR 0008 D7). Once the attempt noted by
 * `markAttempted` may have committed its keys (`savedKeysMayHold`), its choice is locked.
 */
export function useRecoverySecretKeyChoice(
  email: string,
  hasStored: boolean,
  savedKeysMayHold: (email: string) => boolean,
) {
  // Picked for one account: another email starts from its default again.
  const [picked, setPicked] = useState<Held>();
  const [attempted, setAttempted] = useState<Held>();
  const account = normalizeEmail(email);
  const held = attempted && savedKeysMayHold(attempted.account) ? attempted : undefined;
  const locked = held?.account === account;
  const choice = currentChoice(account, hasStored, picked, held);
  const stored = hasStored || choice === "keep";

  return {
    choice,
    options: OPTIONS.filter((option) => stored || option.value !== "keep"),
    locked,
    /** The email stays too: the held keys are that account's. */
    accountLocked: !!held,
    choose: (next: RecoverySecretKeyChoice) => {
      if (!locked) setPicked({ account, choice: next });
    },
    markAttempted: (owner: string) => setAttempted({ account: normalizeEmail(owner), choice }),
    reset: () => {
      setPicked(undefined);
      setAttempted(undefined);
    },
  };
}
