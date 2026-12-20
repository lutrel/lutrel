import {
  AUTO_LOCK_PREFERENCE,
  CLIPBOARD_CLEAR_PREFERENCE,
  REVEAL_TIMEOUT_PREFERENCE,
} from "@repo/client";
import { Screen } from "@repo/ui-native";
import { useRef } from "react";
import { ScrollView } from "react-native";
import {
  AddDeviceSheet,
  type AddDeviceSheetRef,
} from "@/features/settings/components/AddDeviceSheet";
import { AutofillSection } from "@/features/settings/components/AutofillSection";
import { SecretKeySection } from "@/features/settings/components/SecretKeySection";
import {
  SecretKeySheet,
  type SecretKeySheetRef,
  useSecretKeyChange,
} from "@/features/settings/components/SecretKeySheet";
import { SettingsChoice } from "@/features/settings/components/SettingsChoice";
import { TwoFactorSection } from "@/features/settings/components/TwoFactorSection";
import {
  TwoFactorSheet,
  type TwoFactorSheetRef,
} from "@/features/settings/components/TwoFactorSheet";

export default function SecuritySettingsScreen() {
  const twoFactorRef = useRef<TwoFactorSheetRef>(null);
  const secretKeyRef = useRef<SecretKeySheetRef>(null);
  const secretKeyChange = useSecretKeyChange();
  const addDeviceRef = useRef<AddDeviceSheetRef>(null);

  return (
    <Screen>
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-8 pt-4 pb-10"
      >
        <TwoFactorSection sheetRef={twoFactorRef} />

        <AutofillSection />

        <SettingsChoice
          title="Clear clipboard"
          description="Applies to values you copy out of a record."
          preference={CLIPBOARD_CLEAR_PREFERENCE}
        />

        <SettingsChoice
          title="Lock when backgrounded"
          description="Locking clears every key from memory, so you sign in again on return. Anything you were editing but had not saved is lost."
          preference={AUTO_LOCK_PREFERENCE}
        />

        <SettingsChoice
          title="Hide revealed values again"
          description="Applies to passwords and hidden custom fields after you reveal them."
          preference={REVEAL_TIMEOUT_PREFERENCE}
        />

        <SecretKeySection
          change={secretKeyChange}
          sheetRef={secretKeyRef}
          onAddDevice={() => addDeviceRef.current?.open()}
        />
      </ScrollView>
      <TwoFactorSheet ref={twoFactorRef} />
      <SecretKeySheet ref={secretKeyRef} change={secretKeyChange} />
      <AddDeviceSheet ref={addDeviceRef} />
    </Screen>
  );
}
