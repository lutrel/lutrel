import { install } from "react-native-quick-crypto";
import { routeErrorFallback } from "@/components/RouteErrorFallback";

install();

import "react-native-get-random-values";
import "../global.css";

import {
  ClientErrorReporter,
  ClientProvider,
  deviceNameFromPlatform,
  PreferencesProvider,
  SessionContext,
  SessionProvider,
  StoreProvider,
  useSessionRestore,
} from "@repo/client";
import { Toaster } from "@repo/ui-native";
import { DarkTheme, DefaultTheme, Stack, ThemeProvider, usePathname } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { Alert, Platform } from "react-native";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { useResolveClassNames } from "uniwind";
import { SplashScreen } from "@/components/SplashScreen";
import "react-native-reanimated";
import { useContext, useEffect, useLayoutEffect } from "react";
import { useAppActive } from "@/hooks/use-app-active";
import { useGlobalErrorToast } from "@/hooks/use-global-error-toast";
import { usePreferencesStore } from "@/hooks/use-preferences-store";
import { useProfileStore } from "@/hooks/use-profile-store";
import {
  applyAccent,
  applyTheme,
  getStoredAccent,
  getStoredTheme,
  useThemePreference,
} from "@/hooks/use-theme-preference";
import { setErrorRoute } from "@/lib/error-report";
import { RNEventSourcePonyfill } from "@/lib/rn-event-source";

const serverUrl = process.env.EXPO_PUBLIC_SERVER_URL ?? "http://localhost:3000";
const DEVICE_NAME = deviceNameFromPlatform({
  os: Platform.OS,
  version: Platform.Version,
  release: (Platform.constants as { Release?: string }).Release,
});

/** After the lock (`StoreProvider`): another device signed this one out, or the password changed. */
function onSignedOutElsewhere() {
  Alert.alert(
    "Signed out",
    "You were signed out from another device. Changes that hadn't synced stay on this phone and sync after you sign in again.",
  );
}

function Routes() {
  const { vaultUnlocked } = useContext(SessionContext);
  const { status, tryRestore } = useSessionRestore();
  const contentStyle = useResolveClassNames("bg-edge-tint");
  const headerStyle = contentStyle;
  const { preference } = useThemePreference();
  const pathname = usePathname();

  useEffect(() => setErrorRoute(pathname), [pathname]);

  useEffect(() => {
    void tryRestore();
  }, [tryRestore]);

  // While restoring a persisted session (and showing the OS biometric prompt),
  // hold on a splash instead of flashing the login screen.
  if (status === "restoring") {
    return (
      <>
        <SplashScreen />
        <StatusBar style="auto" />
      </>
    );
  }

  return (
    <ThemeProvider value={preference === "dark" ? DarkTheme : DefaultTheme}>
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle,
          headerStyle,
        }}
      >
        <Stack.Protected guard={vaultUnlocked}>
          <Stack.Screen name="(app)" />
        </Stack.Protected>
        <Stack.Protected guard={!vaultUnlocked}>
          <Stack.Screen name="(auth)" />
        </Stack.Protected>
      </Stack>
      <StatusBar style="auto" />
    </ThemeProvider>
  );
}

export default function RootLayout() {
  const preferencesStore = usePreferencesStore();
  const profileStore = useProfileStore();
  const appActive = useAppActive();
  useGlobalErrorToast();

  // Apply the persisted appearance choice. Uniwind's light/dark themes are
  // adaptive; "system" (the default) re-enables tracking the OS color scheme.
  // A layout effect runs after the children subscribed to Uniwind and before
  // the first paint, so the default palette never flashes.
  useLayoutEffect(() => {
    applyTheme(getStoredTheme(preferencesStore));
    applyAccent(getStoredAccent(preferencesStore));
  }, [preferencesStore]);

  return (
    <SafeAreaProvider>
      <KeyboardProvider>
        <PreferencesProvider store={preferencesStore}>
          <SessionProvider>
            <ClientProvider
              serverUrl={serverUrl}
              eventSource={RNEventSourcePonyfill}
              deviceName={DEVICE_NAME}
            >
              <StoreProvider
                profiles={profileStore}
                syncEnabled={appActive}
                onSignedOut={onSignedOutElsewhere}
              >
                <ClientErrorReporter />
                <Routes />
              </StoreProvider>
            </ClientProvider>
          </SessionProvider>
        </PreferencesProvider>
        <Toaster />
      </KeyboardProvider>
    </SafeAreaProvider>
  );
}

export const ErrorBoundary = routeErrorFallback("app");
