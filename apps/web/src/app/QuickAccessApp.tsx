import {
  ClientProvider,
  PreferencesProvider,
  RecordsProvider,
  SessionProvider,
  ShortcutProvider,
  StoreProvider,
} from "@repo/client";
import { ThemeProvider } from "@repo/ui/providers/ThemeProvider";
import { useEffect } from "react";
import { ErrorBoundary } from "react-error-boundary";
import QuickAccess from "@/features/quick-access";
import { usePreferencesStore } from "@/hooks/use-preferences-store";
import { useProfileStore } from "@/hooks/use-profile-store";
import { biometricSupport, desktopDeviceName } from "@/lib/desktop-shell";
import { reportWebError } from "@/lib/error-report";
import ErrorFallback from "./ErrorFallback";
import { SessionRestore } from "./SessionRestore";

const DEVICE_NAME = desktopDeviceName();

/** The window is transparent (tauri.conf.json): only the panel paints, over the window's own blur. */
function useTransparentPage() {
  useEffect(() => {
    for (const element of [document.documentElement, document.body])
      element.style.background = "transparent";
  }, []);
}

/**
 * The desktop app's quick access panel, a page of its own in its own window (apps/desktop/CLAUDE.md, Quick
 * access): it restores the main window's session from the keychain, never syncs, and goes with its window.
 */
export default function QuickAccessApp() {
  const profileStore = useProfileStore();
  const preferencesStore = usePreferencesStore();
  useTransparentPage();

  return (
    <ErrorBoundary
      FallbackComponent={ErrorFallback}
      onError={(error) => reportWebError(error, "render", "app")}
    >
      <ThemeProvider>
        <PreferencesProvider store={preferencesStore}>
          <SessionProvider>
            <ShortcutProvider>
              <ClientProvider serverUrl={import.meta.env.VITE_SERVER_URL} deviceName={DEVICE_NAME}>
                {/* The main window syncs: two pages pushing the same outbox would send it twice. */}
                <StoreProvider
                  profiles={profileStore}
                  syncEnabled={false}
                  biometricSupport={biometricSupport}
                >
                  <RecordsProvider>
                    <SessionRestore>
                      <QuickAccess />
                    </SessionRestore>
                  </RecordsProvider>
                </StoreProvider>
              </ClientProvider>
            </ShortcutProvider>
          </SessionProvider>
        </PreferencesProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
