import {
  RecordsProvider,
  SIGN_UP_KIT_NOTICE,
  SortedRecordsProvider,
  useAutofillSync,
  useAutoReconnect,
  useSignUpKitNotice,
} from "@repo/client";
import { NativeTabs } from "expo-router/unstable-native-tabs";
import { Alert } from "react-native";
import { useCSSVariable } from "uniwind";
import { routeErrorFallback } from "@/components/RouteErrorFallback";
import { useOpenSharedLogin } from "@/features/records/shared-login";
import { useAppActive } from "@/hooks/use-app-active";
import { useAutoLock } from "@/hooks/use-auto-lock";

function showSignUpKitNotice(onRead: () => void) {
  Alert.alert(SIGN_UP_KIT_NOTICE.title, SIGN_UP_KIT_NOTICE.detail, [
    { text: "OK", onPress: onRead },
  ]);
}

export default function AppLayout() {
  const primary = useCSSVariable("--color-primary") as string;
  const mutedForeground = useCSSVariable("--color-muted-foreground") as string;

  // Mounted once for the whole signed-in tree; unmounts with it on lock.
  useAutoLock();
  // Back online after an unlock without the server: attach the session.
  useAutoReconnect();
  useOpenSharedLogin();
  useSignUpKitNotice(showSignUpKitNotice);

  return (
    <RecordsProvider>
      <AutofillSync />
      <SortedRecordsProvider>
        <NativeTabs
          minimizeBehavior="onScrollDown"
          tintColor={primary}
          iconColor={{ default: mutedForeground, selected: primary }}
          labelStyle={{
            default: { color: mutedForeground },
            selected: { color: primary },
          }}
        >
          <NativeTabs.Trigger name="(records)">
            <NativeTabs.Trigger.Label>Home</NativeTabs.Trigger.Label>
            <NativeTabs.Trigger.Icon sf="house.fill" md="home" />
          </NativeTabs.Trigger>

          <NativeTabs.Trigger name="settings">
            <NativeTabs.Trigger.Label>Settings</NativeTabs.Trigger.Label>
            <NativeTabs.Trigger.Icon sf="gear" md="settings" />
          </NativeTabs.Trigger>

          <NativeTabs.Trigger name="(search)" role="search">
            <NativeTabs.Trigger.Label>Search</NativeTabs.Trigger.Label>
          </NativeTabs.Trigger>
        </NativeTabs>
      </SortedRecordsProvider>
    </RecordsProvider>
  );
}

/** Inside `RecordsProvider`: the entries come from the decrypted records. */
function AutofillSync() {
  useAutofillSync(useAppActive());
  return null;
}

export const ErrorBoundary = routeErrorFallback("app");
