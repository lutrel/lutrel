import { secretKeySettingsHint } from "@repo/client";
import { Button, SettingsSection } from "@repo/ui-native";
import type { RefObject } from "react";
import { Text, View } from "react-native";
import type { SecretKeyChange, SecretKeySheetRef } from "./SecretKeySheet";

function SecretKeyActions({
  enabled,
  disabled,
  sheetRef,
}: {
  enabled: boolean | undefined;
  disabled: boolean;
  sheetRef: RefObject<SecretKeySheetRef | null>;
}) {
  if (!enabled) {
    return (
      <Button
        size="lg"
        disabled={disabled || enabled === undefined}
        onPress={() => sheetRef.current?.open("on")}
      >
        Turn on
      </Button>
    );
  }
  return (
    <>
      <Button
        size="lg"
        variant="glass"
        disabled={disabled}
        onPress={() => sheetRef.current?.open("rotate")}
      >
        New secret key
      </Button>
      <Button
        size="lg"
        variant="destructive"
        disabled={disabled}
        onPress={() => sheetRef.current?.open("off")}
      >
        Turn off
      </Button>
    </>
  );
}

function SecretKeyStatus({ enabled }: { enabled: boolean | undefined }) {
  if (enabled === undefined) return null;
  return <Text className="text-[16px] text-foreground">{enabled ? "On" : "Off"}</Text>;
}

/** Web's `SecretKeySettings` (ADR 0008 D6). The changes run in `sheetRef`, outside the scroll view. */
export function SecretKeySection({
  change,
  sheetRef,
  onAddDevice,
}: {
  change: SecretKeyChange;
  sheetRef: RefObject<SecretKeySheetRef | null>;
  onAddDevice: () => void;
}) {
  const { available, enabled, blocked, changing } = change;
  if (!available) return null;

  return (
    <SettingsSection title="Secret key" description={secretKeySettingsHint(blocked, enabled)}>
      <View className="gap-3">
        <SecretKeyStatus enabled={enabled} />
        {/* A setup code holds the key, so only a device that has one offers it. It works offline. */}
        {enabled && (
          <Button size="lg" variant="glass" systemImage="qrcode" onPress={onAddDevice}>
            Add a device
          </Button>
        )}
        <SecretKeyActions enabled={enabled} disabled={blocked || changing} sheetRef={sheetRef} />
      </View>
    </SettingsSection>
  );
}
