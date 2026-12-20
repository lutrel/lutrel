import { parseSetupCode, type SetupCode } from "@repo/client";
import { Button, FieldError } from "@repo/ui-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { useEffect, useRef, useState } from "react";
import { Linking, StyleSheet, Text, View } from "react-native";

function CameraOff({ canAsk, onAsk }: { canAsk: boolean; onAsk: () => void }) {
  return (
    <View className="gap-3">
      <Text className="text-muted-foreground text-sm">
        Lutrel needs the camera to scan the code. You can also type your secret key instead.
      </Text>
      <Button variant="glass" onPress={canAsk ? onAsk : () => void Linking.openSettings()}>
        {canAsk ? "Allow camera" : "Open Settings"}
      </Button>
    </View>
  );
}

function Camera({ onData }: { onData: (data: string) => void }) {
  return (
    <View className="aspect-square w-full overflow-hidden rounded-2xl bg-black">
      <CameraView
        style={StyleSheet.absoluteFill}
        barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
        onBarcodeScanned={({ data }) => onData(data)}
      />
    </View>
  );
}

/** The camera once it is allowed; asks on the first use. */
function PermittedCamera({ onData }: { onData: (data: string) => void }) {
  const [permission, requestPermission] = useCameraPermissions();
  const undetermined = permission?.status === "undetermined";
  useEffect(() => {
    if (undetermined) void requestPermission();
  }, [undetermined, requestPermission]);

  if (!permission) return null;
  if (permission.granted) return <Camera onData={onData} />;
  return <CameraOff canAsk={permission.canAskAgain} onAsk={() => void requestPermission()} />;
}

/** The camera, in place of the sign-in form, until it reads a setup code (ADR 0008 D5). */
export function SetupCodeScanner({ onScan }: { onScan: (code: SetupCode) => void }) {
  const [otherCode, setOtherCode] = useState(false);
  // The camera reports a code on every frame until it is unmounted.
  const scanned = useRef(false);

  const onData = (data: string) => {
    if (scanned.current) return;
    const code = parseSetupCode(data);
    if (!code) return setOtherCode(true);
    scanned.current = true;
    onScan(code);
  };

  return (
    <View className="gap-6">
      <View className="gap-1">
        <Text className="font-display-bold text-[28px] text-foreground tracking-[-0.6px]">
          Scan setup code
        </Text>
        <Text className="text-muted-foreground text-sm">
          On a signed-in device, open Settings → Security → Add a device.
        </Text>
      </View>
      <PermittedCamera onData={onData} />
      {otherCode && <FieldError variant="box" errors={[{ message: "That's not a setup code." }]} />}
    </View>
  );
}
