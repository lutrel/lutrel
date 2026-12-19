import { zodResolver } from "@hookform/resolvers/zod";
import {
  accountProfileEntry,
  RECOVERY_OFFLINE_NOTE,
  SessionContext,
  useRecovery,
  useRecoveryKeyFirst,
  useStore,
} from "@repo/client";
import { localRecoverFormSchema, type RecoverFormValues, recoverFormSchema } from "@repo/schema";
import {
  BottomSheet,
  type BottomSheetRef,
  Button,
  ControlledInput,
  ControlledPasswordInput,
  dismissThenPresent,
  FieldError,
  FormLock,
} from "@repo/ui-native";
import { type Ref, useContext, useImperativeHandle, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { Text, View } from "react-native";
import { RecoveryKeyDialog } from "./RecoveryKeyDialog";

type RecoverSheetProps = {
  ref: Ref<BottomSheetRef>;
  /** Recover the active local vault on the device (ADR 0001 D10): no email, no server. */
  local?: boolean;
  /** Called after the user saves the new recovery key, to open the sign-in sheet. */
  onSwitchToSignIn: () => void;
};

/**
 * "Forgot password?": a local vault's or this device's account's reset happens here, the server following once
 * online. Flow: Recovery in docs/architecture/auth.md.
 */
export function RecoverSheet({
  ref,
  local: localRequested = false,
  onSwitchToSignIn,
}: RecoverSheetProps) {
  const sheetRef = useRef<BottomSheetRef>(null);
  const { profile, profiles } = useStore();
  const { networkOffline } = useContext(SessionContext);
  const local = localRequested && profile?.mode === "local";
  const { recover, recoverLocal, recoveryErrorMessage } = useRecovery();
  const [loading, setLoading] = useState(false);
  const keyFirst = useRecoveryKeyFirst();

  useImperativeHandle(ref, () => ({
    triggerShowHide: (show: boolean) => sheetRef.current?.triggerShowHide(show),
  }));

  const { handleSubmit, control, reset } = useForm<RecoverFormValues>({
    resolver: zodResolver(local ? localRecoverFormSchema : recoverFormSchema),
    defaultValues: { email: "", recoveryKey: "", password: "", confirmPassword: "" },
  });
  const email = useWatch({ control, name: "email" });
  const offline = networkOffline && !local && !!accountProfileEntry(profiles, email ?? "");

  const resetPassword = async (
    { email, recoveryKey, password }: RecoverFormValues,
    newKey: Uint8Array,
  ) => {
    // Back from the key dialog: errors show here.
    sheetRef.current?.triggerShowHide(true);
    setLoading(true);
    let done = false;
    try {
      done = local
        ? await recoverLocal(recoveryKey, password, newKey)
        : await recover(email, recoveryKey, password, newKey);
    } finally {
      setLoading(false);
    }
    if (!done) return;
    keyFirst.discard();
    dismissThenPresent(sheetRef, () => {
      reset();
      onSwitchToSignIn();
    });
  };

  // The new key is saved before anything commits it (ADR 0008 rule 2).
  const onSubmit = (values: RecoverFormValues) => {
    const owner = local ? "" : values.email;
    const show = keyFirst.withSavedKey(owner, (newKey) => void resetPassword(values, newKey));
    if (show) sheetRef.current?.triggerShowHide(false);
  };

  return (
    <>
      <RecoveryKeyDialog
        recoveryKey={keyFirst.shown}
        email={local ? undefined : email}
        description={
          local
            ? "Save this new recovery key before your password is reset. It replaces your old one once the reset goes through, so keep the old one until then. It never leaves this device."
            : "Save this new recovery key before your password is reset. It replaces your old one once the reset goes through, so keep the old one until then. It is never sent to the server."
        }
        onDone={keyFirst.onSaved}
      />

      <BottomSheet
        ref={sheetRef}
        snapPoints={["full"]}
        className="gap-6 px-6 pt-7 pb-6"
        footer={
          <Button size="lg" loading={loading} onPress={handleSubmit(onSubmit)}>
            Reset password
          </Button>
        }
      >
        <View className="gap-1">
          <Text className="font-display-bold text-[28px] text-foreground tracking-[-0.6px]">
            Reset password
          </Text>
          <Text className="text-muted-foreground text-sm">
            {local
              ? "Use the recovery key you saved when you created this vault."
              : "Use the recovery key you saved when you signed up. You'll be signed out on all devices."}
          </Text>
        </View>

        <FormLock locked={loading} className="gap-5">
          {!local && (
            <ControlledInput
              control={control}
              name="email"
              label="Email"
              autoCapitalize="none"
              autoComplete="username"
              keyboardType="email-address"
              textContentType="emailAddress"
            />
          )}
          <ControlledInput
            control={control}
            name="recoveryKey"
            label="Recovery key"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect={false}
            spellCheck={false}
          />
          <ControlledPasswordInput
            control={control}
            name="password"
            label="New password"
            textContentType="newPassword"
          />
          <ControlledPasswordInput
            control={control}
            name="confirmPassword"
            label="Confirm new password"
            textContentType="newPassword"
          />
        </FormLock>

        {recoveryErrorMessage ? (
          <FieldError variant="box" errors={[{ message: recoveryErrorMessage }]} />
        ) : (
          offline && (
            <Text className="text-muted-foreground text-sm">
              You&apos;re offline. {RECOVERY_OFFLINE_NOTE}
            </Text>
          )
        )}
      </BottomSheet>
    </>
  );
}
