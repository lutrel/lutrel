import { useEffect } from "react";
import type { FieldValues, UseFormWatch } from "react-hook-form";

/** Calls `onEdit` on each change the user types, not on a reset or `setValue`: a shown error no longer applies. */
export function useFormEdit<T extends FieldValues>(watch: UseFormWatch<T>, onEdit?: () => void) {
  useEffect(() => {
    if (!onEdit) return;
    const subscription = watch((_, { type }) => {
      if (type === "change") onEdit();
    });
    return () => subscription.unsubscribe();
  }, [watch, onEdit]);
}
