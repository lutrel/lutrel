import type { BottomSheetRef } from "@repo/ui-native";
import { type RefObject, useEffect } from "react";

/** The native sheet drops a show that comes before it has finished closing. */
const SHEET_CLOSE_MS = 500;

/** Swiped away meanwhile: the failure says which kit holds, so show it. A lock unmounts this first. */
export function useShowSheetOnError(sheetRef: RefObject<BottomSheetRef | null>, error: unknown) {
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => sheetRef.current?.triggerShowHide(true), SHEET_CLOSE_MS);
    return () => clearTimeout(timer);
  }, [error, sheetRef]);
}
