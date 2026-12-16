import { useCallback, useSyncExternalStore } from "react";
import {
  clearUnsentErrorReports,
  getUnsentErrorReports,
  setErrorReportStore,
  setErrorReportsEnabled,
  subscribeToErrorReports,
} from "../errors/error-report-queue";
import { PREF_KEYS } from "../preferences/preference-keys";
import { usePreferences } from "../providers/PreferencesProvider";
import { isBoolean, usePreference } from "./use-preference";

export const ERROR_REPORTS_HINT =
  "Sends crash details to your Lutrel server: error type, code locations, app version, system and screen. Never messages or vault data.";

export function useErrorReports() {
  const store = usePreferences();
  const [enabled, setPreference] = usePreference(PREF_KEYS.errorReports, false, isBoolean);
  const unsent = useSyncExternalStore(
    subscribeToErrorReports,
    getUnsentErrorReports,
    getUnsentErrorReports,
  );

  const setEnabled = useCallback(
    (next: boolean) => {
      setErrorReportStore(store);
      setPreference(next);
      setErrorReportsEnabled(next);
    },
    [store, setPreference],
  );

  return { enabled, setEnabled, unsent, clearUnsent: clearUnsentErrorReports };
}
