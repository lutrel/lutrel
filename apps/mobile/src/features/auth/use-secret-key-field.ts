import {
  type SecretKeyChoice,
  secretKeyView,
  shownSecretKey,
  submittedSecretKey,
  useStoredSecretKey,
} from "@repo/client";
import { normalizeEmail, type SecretKey, wipe } from "@repo/crypto";
import type { BottomSheetRef } from "@repo/ui-native";
import { type Ref, type RefObject, useImperativeHandle, useState } from "react";

/** Exposes a sheet's handle and counts its openings: the `revision` of `useSecretKeyField`. */
export function useSheetOpenings(
  ref: Ref<BottomSheetRef>,
  sheetRef: RefObject<BottomSheetRef | null>,
) {
  const [openings, setOpenings] = useState(0);

  useImperativeHandle(ref, () => ({
    triggerShowHide: (show: boolean) => {
      setOpenings((count) => count + Number(show));
      sheetRef.current?.triggerShowHide(show);
    },
  }));

  return openings;
}

export type SecretKeyFieldState = ReturnType<typeof useSecretKeyField>;

/**
 * What a sheet's secret key field shows and sends (ADR 0008 D4). A sheet stays mounted, so it
 * passes a new `revision` each time it opens: the stored key is read again and the pick starts over.
 */
export function useSecretKeyField(email: string, input: string, revision: number) {
  const stored = useStoredSecretKey(email, revision);
  const [picked, setPicked] = useState<{ for: string; choice: SecretKeyChoice }>();
  // Picked for one email's profile: another email starts over.
  const pickedFor = `${revision}:${normalizeEmail(email)}`;
  const choice = picked?.for === pickedFor ? picked.choice : undefined;
  const view = secretKeyView(stored === true, choice, input);
  const [sent, setSent] = useState<"sent" | "empty">();

  /** Runs a sign-in with the key as the field shows it, wiped afterwards. */
  async function submit<T>(signIn: (secretKey: SecretKey | null | undefined) => Promise<T>) {
    const secretKey = submittedSecretKey(shownSecretKey(view, input, stored));
    setSent(secretKey === null ? "empty" : "sent");
    try {
      return await signIn(secretKey);
    } finally {
      if (secretKey) wipe(secretKey);
    }
  }

  return {
    view,
    hasStored: stored === true,
    choose: (next: SecretKeyChoice) => setPicked({ for: pickedFor, choice: next }),
    /** Whether the last sign-in sent a key (`signInErrorMessage`). */
    sent,
    submit,
  };
}
