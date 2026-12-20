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

/** What a recovery hands the sign-in after it (ADR 0008 D7); `secretKey` as shown, `null` none. */
export type SignInHandOff = { email: string; secretKey: string | null };

/** Both set the sign-in sheet up before it opens: a picked profile's unlock, or a recovery's. */
export type SignInSheetRef = BottomSheetRef & {
  showUnlock: () => void;
  prefill: (handOff: SignInHandOff) => void;
};

/** Exposes a sheet's handle and counts its openings: the `revision` of `useSecretKeyField`. */
export function useSheetOpenings<T extends BottomSheetRef>(
  ref: Ref<T>,
  sheetRef: RefObject<BottomSheetRef | null>,
  extra?: Omit<T, keyof BottomSheetRef>,
) {
  const [openings, setOpenings] = useState(0);

  useImperativeHandle(
    ref,
    () =>
      ({
        ...extra,
        triggerShowHide: (show: boolean) => {
          setOpenings((count) => count + Number(show));
          sheetRef.current?.triggerShowHide(show);
        },
      }) as T,
  );

  return openings;
}

function handedChoice(email: string, noKeyFor: string | undefined) {
  if (noKeyFor === undefined) return undefined;
  return normalizeEmail(noKeyFor) === normalizeEmail(email) ? "none" : undefined;
}

export type SecretKeyFieldState = ReturnType<typeof useSecretKeyField>;

/**
 * What a sheet's secret key field shows and sends (ADR 0008 D4). A sheet stays mounted, so it
 * passes a new `revision` each time it opens: the stored key is read again and the pick starts over.
 * `noKeyFor`: the email a recovery left without a key, which starts on "none".
 */
export function useSecretKeyField(
  email: string,
  input: string,
  revision: number,
  noKeyFor?: string,
) {
  const stored = useStoredSecretKey(email, revision);
  const [picked, setPicked] = useState<{ for: string; choice: SecretKeyChoice }>();
  // Picked for one email's profile: another email starts over.
  const pickedFor = `${revision}:${normalizeEmail(email)}`;
  const choice = picked?.for === pickedFor ? picked.choice : handedChoice(email, noKeyFor);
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
    /** A scanned setup code: its key is the one typed for `forEmail`, whatever that profile stores. */
    typedFor: (forEmail: string) =>
      setPicked({ for: `${revision}:${normalizeEmail(forEmail)}`, choice: "type" }),
    /** Whether the last sign-in sent a key (`signInErrorMessage`). */
    sent,
    submit,
  };
}
