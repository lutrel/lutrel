import {
  STORED_SECRET_KEY_UNREADABLE,
  useRecovery,
  useRecoveryKeyFirst,
  useRecoverySecretKey,
  useRecoverySecretKeyChoice,
  useStoredSecretKey,
} from "@repo/client";
import { formatSecretKey, type SecretKey } from "@repo/crypto";
import type { RecoverFormValues } from "@repo/schema";
import type { BottomSheetRef } from "@repo/ui-native";
import { logError } from "@repo/util";
import { type RefObject, useState } from "react";
import type { SignInHandOff } from "./use-secret-key-field";

type RecoverResetOptions = {
  sheetRef: RefObject<BottomSheetRef | null>;
  /** How often the sheet opened: the stored key is read again. */
  openings: number;
  local: boolean;
  email: string;
  /** The reset went through; `handOff` for an account's (ADR 0008 D7). */
  onReset: (handOff: SignInHandOff | undefined) => void;
};

/** The sheet's reset, in web's order: the recovery key checked, the new keys saved, then the write. */
export function useRecoverReset({
  sheetRef,
  openings,
  local,
  email,
  onReset,
}: RecoverResetOptions) {
  const { checkRecoveryKey, recover, recoverLocal, recoveryErrorMessage, savedKeysMayHold } =
    useRecovery();
  const [loading, setLoading] = useState(false);
  const keyFirst = useRecoveryKeyFirst();
  const secretKeys = useRecoverySecretKey();
  const stored = useStoredSecretKey(local ? "" : email, openings) === true;
  const secretKey = useRecoverySecretKeyChoice(email, stored, savedKeysMayHold);
  // The account's key, shown in the kit.
  const [kitSecretKey, setKitSecretKey] = useState<SecretKey | null>(null);
  const [keyReadError, setKeyReadError] = useState<string>();

  const resetPassword = async (
    values: RecoverFormValues,
    newKey: Uint8Array,
    chosenKey: SecretKey | null,
  ) => {
    // Back from the key dialog: errors show here.
    sheetRef.current?.triggerShowHide(true);
    setLoading(true);
    let done = false;
    try {
      done = local
        ? await recoverLocal(values.recoveryKey, values.password, newKey)
        : await recover(values.email, values.recoveryKey, values.password, newKey, chosenKey);
    } finally {
      setLoading(false);
    }
    if (!done) return;
    // Formatted before `discard` wipes the key.
    const handOff = signInHandOff(local, values.email, chosenKey);
    keyFirst.discard();
    secretKeys.discard();
    onReset(handOff);
  };

  /** The chosen key, held for the kit; undefined when this device's can't be read. */
  const takeSecretKey = async (owner: string) => {
    try {
      const chosen = await secretKeys.take(owner, secretKey.choice);
      // A kit without this key would be incomplete: draw a new one.
      if (chosen.changed) keyFirst.discard();
      secretKey.markAttempted(owner);
      setKitSecretKey(chosen.key);
      return chosen;
    } catch (err) {
      logError("Reading the stored secret key failed", err);
      setKeyReadError(STORED_SECRET_KEY_UNREADABLE);
      return undefined;
    }
  };

  /** The account's key from this reset on, once the recovery key passed; none stops the reset. */
  const prepare = async (values: RecoverFormValues) => {
    setKeyReadError(undefined);
    setLoading(true);
    try {
      const owner = local ? undefined : values.email;
      if (!(await checkRecoveryKey(values.recoveryKey, owner))) return undefined;
      return owner === undefined ? { key: null } : await takeSecretKey(owner);
    } finally {
      setLoading(false);
    }
  };

  // Both new keys are saved before anything commits them (ADR 0008 rule 2).
  const submit = async (values: RecoverFormValues) => {
    const chosen = await prepare(values);
    if (!chosen) return;
    const owner = local ? "" : values.email;
    const show = keyFirst.withSavedKey(
      owner,
      (newKey) => void resetPassword(values, newKey, chosen.key),
    );
    if (show) sheetRef.current?.triggerShowHide(false);
  };

  return {
    submit,
    loading,
    errorMessage: keyReadError ?? recoveryErrorMessage,
    secretKey,
    newRecoveryKey: keyFirst.shown,
    kitSecretKey,
    onKeyStored: () => {
      // The held key is wiped once the sign-in has it: the closed dialog keeps no reference.
      setKitSecretKey(null);
      keyFirst.onSaved();
    },
  };
}

function signInHandOff(local: boolean, email: string, key: SecretKey | null) {
  if (local) return undefined;
  return { email, secretKey: key && formatSecretKey(key) };
}
