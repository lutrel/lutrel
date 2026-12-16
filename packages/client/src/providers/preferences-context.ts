import { createContext, useContext } from "react";
import type { PreferencesStore } from "../preferences/PreferencesStore";

export const PreferencesContext = createContext<PreferencesStore | null>(null);

export function usePreferences(): PreferencesStore {
  const ctx = useContext(PreferencesContext);
  if (!ctx) throw new Error("usePreferences must be used within PreferencesProvider");
  return ctx;
}
