import { zodResolver } from "@hookform/resolvers/zod";
import {
  accountProfileEntry,
  RECOVERY_OFFLINE_NOTE,
  recoveryKitDescription,
  SessionContext,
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
import { type Ref, useContext, useRef } from "react";
import { useForm, useWatch } from "react-hook-form";
import { Text, View } from "react-native";
import { useRecoverReset } from "../use-recover-reset";
import { type SignInHandOff, useSheetOpenings } from "../use-secret-key-field";
import { RecoveryKeyDialog } from "./RecoveryKeyDialog";
import { SecretKeyChoiceField } from "./SecretKeyChoiceField";

/** `prefill`: the email the sign-in sheet had, set before the sheet opens. */
export type RecoverSheetRef = BottomSheetRef & { prefill: (email: string) => void };

type RecoverSheetProps = {
  ref: Ref<RecoverSheetRef>;
  /** Recover the active local vault on the device (ADR 0001 D10): no email, no server. */
  local?: boolean;
  /** Called after the reset, to open the sign-in sheet; `handOff` for an account's. */
  onSwitchToSignIn: (handOff?: SignInHandOff) => void;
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
  const { handleSubmit, control, reset, setValue } = useForm<RecoverFormValues>({
    resolver: zodResolver(local ? localRecoverFormSchema : recoverFormSchema),
    defaultValues: { email: "", recoveryKey: "", password: "", confirmPassword: "" },
  });
  const email = useWatch({ control, name: "email" }) ?? "";
  const offline = networkOffline && !local && !!accountProfileEntry(profiles, email);
  const openings = useSheetOpenings<RecoverSheetRef>(ref, sheetRef, {
    prefill: (next) => {
      // Locked: an attempt's saved keys belong to the email in the field.
      if (next && !recovery.secretKey.accountLocked) setValue("email", next);
    },
  });

  const recovery = useRecoverReset({
    sheetRef,
    openings,
    local,
    email,
    onReset: (handOff) =>
      dismissThenPresent(sheetRef, () => {
        reset();
        recovery.secretKey.reset();
        onSwitchToSignIn(handOff);
      }),
  });
  const { secretKey, loading, errorMessage } = recovery;

  return (
    <>
      <RecoveryKeyDialog
        recoveryKey={recovery.newRecoveryKey}
        email={local ? undefined : email}
        secretKey={local ? undefined : recovery.kitSecretKey}
        description={recoveryKitDescription(local, !!recovery.kitSecretKey)}
        onDone={recovery.onKeyStored}
      />

      <BottomSheet
        ref={sheetRef}
        snapPoints={["full"]}
        className="gap-6 px-6 pt-7 pb-6"
        footer={
          <Button size="lg" loading={loading} onPress={handleSubmit(recovery.submit)}>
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
              editable={!secretKey.accountLocked}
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
          {!local && <SecretKeyChoiceField {...secretKey} />}
        </FormLock>

        {errorMessage ? (
          <FieldError variant="box" errors={[{ message: errorMessage }]} />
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
