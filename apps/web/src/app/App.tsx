import {
  ClientErrorReporter,
  ClientProvider,
  deviceNameFromUserAgent,
  PreferencesProvider,
  RecordsProvider,
  SessionProvider,
  ShortcutProvider,
  StoreProvider,
} from "@repo/client";
import { Toaster } from "@repo/ui/components/Toaster";
import { ThemeProvider } from "@repo/ui/providers/ThemeProvider";
import { useEffect } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { onSignedOutElsewhere, SecondFactorPromptRoot } from "@/features/auth";
import { usePreferencesStore } from "@/hooks/use-preferences-store";
import { useProfileStore } from "@/hooks/use-profile-store";
import { biometricSupport, desktopDeviceName, isDesktopShell } from "@/lib/desktop-shell";
import { reportWebError } from "@/lib/error-report";
import ErrorFallback from "./ErrorFallback";
import Routes from "./routes";
import { SessionRestore } from "./SessionRestore";
import { useGlobalErrorToast } from "./use-global-error-toast";

const DEVICE_NAME = isDesktopShell()
  ? desktopDeviceName()
  : deviceNameFromUserAgent(navigator.userAgent);

/** Phones: toasts sit above the vault's bottom dock (`MobileVault`). */
const PHONE_TOAST_BOTTOM = "calc(var(--dock-inset) + var(--dock-height) + 0.75rem)";

function App() {
  const profileStore = useProfileStore();
  const preferencesStore = usePreferencesStore();
  useGlobalErrorToast();
  useEffect(() => {
    // `import.meta.env.DEV` is false in a production build, so the hook's chunk is never emitted.
    if (!import.meta.env.DEV || isDesktopShell()) return;
    void import("./debug-hook").then(({ installDebugHook }) => installDebugHook(profileStore));
  }, [profileStore]);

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
                <StoreProvider
                  profiles={profileStore}
                  onSignedOut={onSignedOutElsewhere}
                  biometricSupport={biometricSupport}
                >
                  <RecordsProvider>
                    <ClientErrorReporter />
                    <Toaster mobileOffset={{ bottom: PHONE_TOAST_BOTTOM }} />
                    <SecondFactorPromptRoot>
                      <SessionRestore>
                        <Routes />
                      </SessionRestore>
                    </SecondFactorPromptRoot>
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

export default App;
