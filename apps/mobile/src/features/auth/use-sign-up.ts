import {
  RECOVERY_SECRET_KEY_LOCKED_NOTE,
  registrationKitDescription,
  useRegistration,
  useRegistrationKit,
} from "@repo/client";
import { formatSecretKey, type SecretKey } from "@repo/crypto";
import { type BottomSheetRef, dismissThenPresent } from "@repo/ui-native";
import { type RefObject, useState } from "react";
import type { SignInHandOff } from "./use-secret-key-field";

type SignUpValues = { email: string; password: string };

/** While `locked`, the choice of the kit held for the account, else the user's. */
function keptChoice(locked: boolean, held: boolean | undefined, picked: boolean): boolean {
  return (locked ? held : undefined) ?? picked;
}

/**
 * The sheet's registration (ADR 0008 D4, From registration to the first sign-in): the kit, with
 * the secret key unless skipped, saved first; the key then goes with the email to the sign-in.
 */
export function useSignUp(
  sheetRef: RefObject<BottomSheetRef | null>,
  email: string,
  onSwitchToSignIn: (handOff: SignInHandOff) => void,
) {
  const { registerNewUser, registrationErrorText, mayHaveCreated } = useRegistration();
  const [loading, setLoading] = useState(false);
  // Preselected (ADR 0008 D6).
  const [withSecretKey, setWithSecretKey] = useState(true);
  const kit = useRegistrationKit();
  // An attempt that may have created the account keeps its kit, so its choice too.
  const locked = mayHaveCreated(email);
  const heldChoice = kit.heldChoice(email);
  const secretKeyChosen = keptChoice(locked, heldChoice, withSecretKey);

  const register = async (
    { email, password }: SignUpValues,
    recoveryKey: Uint8Array,
    secretKey: SecretKey | null,
  ) => {
    // Back from the key dialog: errors show here.
    sheetRef.current?.triggerShowHide(true);
    setLoading(true);
    let result: Awaited<ReturnType<typeof registerNewUser>>;
    try {
      result = await registerNewUser(email, password, recoveryKey, undefined, secretKey);
    } finally {
      setLoading(false);
    }
    // No account has this kit: a later attempt draws a new one.
    if (result === "not_in_use") kit.discard();
    if (result !== "done") return;
    // Formatted before `discard` wipes the key: the sign-in opens with it.
    const handOff = { email, secretKey: secretKey && formatSecretKey(secretKey) };
    kit.discard();
    dismissThenPresent(sheetRef, () => onSwitchToSignIn(handOff));
  };

  // The kit is saved before the account is created (ADR 0008 rule 2).
  const submit = (values: SignUpValues) => {
    const show = kit.withSavedKit(
      values.email,
      secretKeyChosen,
      mayHaveCreated(values.email),
      (recoveryKey, secretKey) => void register(values, recoveryKey, secretKey),
    );
    if (show) sheetRef.current?.triggerShowHide(false);
  };

  return {
    submit,
    loading,
    errorMessage: registrationErrorText,
    option: {
      checked: secretKeyChosen,
      onChange: setWithSecretKey,
      lockedNote: locked ? RECOVERY_SECRET_KEY_LOCKED_NOTE : undefined,
    },
    dialog: {
      recoveryKey: kit.recoveryKey,
      secretKey: kit.secretKey,
      description: registrationKitDescription(!!kit.secretKey),
      onDone: kit.onSaved,
    },
  };
}
