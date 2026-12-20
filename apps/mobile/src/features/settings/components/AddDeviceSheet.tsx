import { zodResolver } from "@hookform/resolvers/zod";
import {
  ADD_DEVICE_COPY,
  qrCodePath,
  SETUP_CODE_ERROR_MESSAGES,
  type SetupCodeError,
  useSetupCode,
} from "@repo/client";
import { type TwoFactorPasswordFormValues, twoFactorPasswordFormSchema } from "@repo/schema";
import {
  BottomSheet,
  type BottomSheetRef,
  Button,
  ControlledPasswordInput,
  FieldError,
  FormLock,
  toast,
} from "@repo/ui-native";
import { type Ref, useImperativeHandle, useMemo, useRef } from "react";
import { type Control, useForm } from "react-hook-form";
import { Text, View } from "react-native";
import { QrCode } from "@/components/QrCode";
import { useCopySecret } from "@/lib/clipboard";

export type AddDeviceSheetRef = { open: () => void };

/** The code on screen only: no share or print, so it never becomes a file (ADR 0008 D5). */
function SetupCodeView({ code }: { code: string }) {
  const qr = useMemo(() => qrCodePath(code), [code]);
  const copy = useCopySecret();

  return (
    <View className="gap-4">
      <QrCode qr={qr} label="Setup code QR code" className="self-center" />
      <Text selectable className="font-mono text-foreground text-xs">
        {code}
      </Text>
      <Button
        variant="glass"
        systemImage="doc.on.doc"
        onPress={() => {
          void copy(code).then((copied) => {
            if (copied) toast.success("Setup code copied");
            else toast.error("Couldn't copy the setup code");
          });
        }}
      >
        Copy
      </Button>
    </View>
  );
}

function PasswordStep({
  control,
  pending,
  error,
}: {
  control: Control<TwoFactorPasswordFormValues>;
  pending: boolean;
  error?: SetupCodeError;
}) {
  return (
    <FormLock locked={pending} className="gap-5">
      <ControlledPasswordInput
        control={control}
        name="password"
        label="Password"
        textContentType="password"
      />
      {error && (
        <FieldError variant="box" errors={[{ message: SETUP_CODE_ERROR_MESSAGES[error] }]} />
      )}
    </FormLock>
  );
}

function SheetButton({
  shown,
  pending,
  onSubmit,
  onDone,
}: {
  shown: boolean;
  pending: boolean;
  onSubmit: () => void;
  onDone: () => void;
}) {
  return (
    <Button size="lg" loading={pending} onPress={shown ? onDone : onSubmit}>
      {shown ? "Done" : "Show setup code"}
    </Button>
  );
}

/** Web's `AddDeviceRow` dialog: the master password, then the setup code. */
export function AddDeviceSheet({ ref }: { ref: Ref<AddDeviceSheetRef> }) {
  const sheetRef = useRef<BottomSheetRef>(null);
  const { code, error, pending, showSetupCode, clear } = useSetupCode();
  const { handleSubmit, control, reset } = useForm<TwoFactorPasswordFormValues>({
    resolver: zodResolver(twoFactorPasswordFormSchema),
    defaultValues: { password: "" },
  });
  // Neither the password nor the code outlives the sheet.
  const discard = () => {
    clear();
    reset();
  };

  useImperativeHandle(ref, () => ({
    open: () => {
      discard();
      sheetRef.current?.triggerShowHide(true);
    },
  }));

  return (
    <BottomSheet
      ref={sheetRef}
      snapPoints={["full"]}
      onDismiss={discard}
      className="gap-6 px-6 pt-7 pb-6"
      footer={
        <SheetButton
          shown={code !== undefined}
          pending={pending}
          onSubmit={handleSubmit(({ password }) => showSetupCode(password))}
          // `onDismiss` doesn't fire for a programmatic close.
          onDone={() => {
            discard();
            sheetRef.current?.triggerShowHide(false);
          }}
        />
      }
    >
      <View className="gap-1">
        <Text className="font-display-bold text-[28px] text-foreground tracking-[-0.6px]">
          {ADD_DEVICE_COPY.label}
        </Text>
        <Text className="text-muted-foreground text-sm">
          {code ? ADD_DEVICE_COPY.shown : ADD_DEVICE_COPY.confirm}
        </Text>
      </View>

      {code ? (
        <SetupCodeView code={code} />
      ) : (
        <PasswordStep control={control} pending={pending} error={error} />
      )}
    </BottomSheet>
  );
}
