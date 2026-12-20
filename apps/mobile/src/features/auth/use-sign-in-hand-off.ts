import type { BottomSheetRef } from "@repo/ui-native";
import { type Ref, type RefObject, useState } from "react";
import { type SignInHandOff, type SignInSheetRef, useSheetOpenings } from "./use-secret-key-field";

/**
 * The sign-in sheet's handle: its openings, a picked profile's unlock, and what a recovery filled
 * in (ADR 0008 D7).
 * `fill` puts that into the form, which then signs in by email: an unlock sends no typed key.
 */
export function useSignInHandOff(
  ref: Ref<SignInSheetRef>,
  sheetRef: RefObject<BottomSheetRef | null>,
  showUnlock: () => void,
  fill: (handOff: SignInHandOff) => void,
) {
  const [handOff, setHandOff] = useState<SignInHandOff>({ email: "", secretKey: "" });
  const openings = useSheetOpenings(ref, sheetRef, {
    showUnlock,
    prefill: (next: SignInHandOff) => {
      setHandOff(next);
      fill(next);
    },
  });

  return {
    openings,
    email: handOff.email,
    noKeyFor: handOff.secretKey === null ? handOff.email : undefined,
  };
}
