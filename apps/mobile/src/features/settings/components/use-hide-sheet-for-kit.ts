import type { BottomSheetRef } from "@repo/ui-native";
import { type RefObject, useEffect, useRef } from "react";

/** Takes the sheet out of the way of the kit dialog: hidden, not dismissed, so its input stays. */
export function useHideSheetForKit(sheetRef: RefObject<BottomSheetRef | null>, kit: unknown) {
  const hidden = useRef(false);

  useEffect(() => {
    if (!kit) return;
    hidden.current = true;
    sheetRef.current?.triggerShowHide(false);
  }, [kit, sheetRef]);

  /** Back from the kit: errors show in the sheet. */
  const show = () => {
    sheetRef.current?.triggerShowHide(true);
    hidden.current = false;
  };

  return { hidden, show };
}
