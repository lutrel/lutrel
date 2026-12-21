import { zodResolver } from "@hookform/resolvers/zod";
import { type CreateLocalVaultError, useCreateLocalVault, usePasswordStrength } from "@repo/client";
import { passwordSchema } from "@repo/schema";
import {
  BottomSheet,
  type BottomSheetRef,
  Button,
  ControlledInput,
  ControlledPasswordInput,
  dismissThenPresent,
  FieldError,
  FormLock,
  StrengthMeter,
} from "@repo/ui-native";
import { type Ref, useImperativeHandle, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { Text, View } from "react-native";
import z from "zod";
import { RecoveryKeyDialog } from "./RecoveryKeyDialog";

const localVaultSchema = z
  .object({
    name: z.string().max(60),
    password: passwordSchema,
    confirmPassword: z.string(),
  })
  .refine((v) => v.password === v.confirmPassword, {
    path: ["confirmPassword"],
    message: "Passwords do not match",
  });

type FormValues = z.infer<typeof localVaultSchema>;

const ERROR_MESSAGES: Record<CreateLocalVaultError, string> = {
  failed: "Creating the vault failed. Please try again.",
  save_failed:
    "Saving the vault failed. Please try again: you'll get a new recovery key, the last one opens nothing.",
  unlock_failed:
    "Your vault was created, but it couldn't be opened. Close this and unlock it with your password.",
};

type CreateLocalVaultSheetProps = {
  ref: Ref<BottomSheetRef>;
};

/**
 * A vault on this device only: no server, no account, no email (ADR 0001 D2),
 * added next to the profiles already on the device.
 */
export function CreateLocalVaultSheet({ ref }: CreateLocalVaultSheetProps) {
  const sheetRef = useRef<BottomSheetRef>(null);
  const { createLocalVault, finishLocalVault, createError } = useCreateLocalVault();
  const [loading, setLoading] = useState(false);
  const [recoveryKey, setRecoveryKey] = useState<Uint8Array | null>(null);
  const [vaultName, setVaultName] = useState("");

  useImperativeHandle(ref, () => ({
    triggerShowHide: (show: boolean) => sheetRef.current?.triggerShowHide(show),
  }));

  const { handleSubmit, control } = useForm<FormValues>({
    resolver: zodResolver(localVaultSchema),
    defaultValues: { name: "", password: "", confirmPassword: "" },
  });

  const password = useWatch({ control, name: "password" });
  const strength = usePasswordStrength(password);

  const onSubmit = async ({ name, password }: FormValues) => {
    setLoading(true);
    let key: Uint8Array | undefined;
    try {
      key = await createLocalVault(password, name);
    } finally {
      setLoading(false);
    }
    if (!key) return;
    dismissThenPresent(sheetRef, () => {
      setVaultName(name);
      setRecoveryKey(key);
    });
  };

  return (
    <>
      <RecoveryKeyDialog
        recoveryKey={recoveryKey}
        name={vaultName}
        onDone={() => {
          setRecoveryKey(null);
          // Unlocking swaps the root guard over to the app. If saving or unlocking
          // fails, the sheet comes back to say which.
          void finishLocalVault().then((outcome) => {
            if (outcome !== "opened") sheetRef.current?.triggerShowHide(true);
          });
        }}
      />

      <BottomSheet
        ref={sheetRef}
        snapPoints={["full"]}
        className="gap-6 px-6 pt-7 pb-6"
        footer={
          <Button size="lg" loading={loading} onPress={handleSubmit(onSubmit)}>
            Create vault
          </Button>
        }
      >
        <View className="gap-1">
          <Text className="font-display-bold text-[28px] text-foreground tracking-[-0.6px]">
            Vault on this device
          </Text>
          <Text className="text-muted-foreground text-sm">
            No account, nothing leaves this device. You can add an account to sync later.
          </Text>
        </View>

        <FormLock locked={loading} className="gap-5">
          <ControlledInput
            control={control}
            name="name"
            label="Name (optional)"
            placeholder="e.g. Personal"
            autoCapitalize="words"
          />
          <ControlledPasswordInput
            control={control}
            name="password"
            label="Password"
            textContentType="newPassword"
            note={
              strength && (
                <StrengthMeter
                  level={strength.level}
                  label={strength.label}
                  hint={strength.warning}
                />
              )
            }
          />
          <ControlledPasswordInput
            control={control}
            name="confirmPassword"
            label="Confirm password"
            textContentType="newPassword"
          />
        </FormLock>

        {createError && (
          <FieldError variant="box" errors={[{ message: ERROR_MESSAGES[createError] }]} />
        )}
      </BottomSheet>
    </>
  );
}
