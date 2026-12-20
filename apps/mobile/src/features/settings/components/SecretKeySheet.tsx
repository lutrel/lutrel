import { zodResolver } from "@hookform/resolvers/zod";
import {
  SECRET_KEY_ACTION_COPY,
  SECRET_KEY_KIT_DESCRIPTION,
  type SecretKeyAction,
  secretKeyChangeMessage,
  useChangeSecretKey,
  useSecondFactorRequest,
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
import { type Ref, useEffect, useImperativeHandle, useRef, useState } from "react";
import { type Control, useForm } from "react-hook-form";
import { Text, View } from "react-native";
import { RecoveryKeyDialog } from "@/features/auth/components/RecoveryKeyDialog";
import { SecondFactorStep } from "@/features/auth/components/SecondFactorStep";
import { useHideSheetForKit } from "./use-hide-sheet-for-kit";

/** One state for the section and the sheet, so "On" is read again after a change. */
export function useSecretKeyChange() {
  // Two-factor on: both logins (before and after the change) ask in the sheet.
  const secondFactor = useSecondFactorRequest();
  return { ...useChangeSecretKey(secondFactor.prompt), secondFactor };
}

export type SecretKeyChange = ReturnType<typeof useSecretKeyChange>;

export type SecretKeySheetRef = { open: (action: SecretKeyAction) => void };

function KitDialog({ kit, onDone }: { kit: SecretKeyChange["kit"]; onDone: () => void }) {
  if (!kit) return null;
  return (
    <RecoveryKeyDialog
      recoveryKey={kit.recoveryKey}
      secretKey={kit.secretKey}
      email={kit.email}
      description={SECRET_KEY_KIT_DESCRIPTION}
      onDone={onDone}
    />
  );
}

function SubmitButton({
  action,
  loading,
  onPress,
}: {
  action: SecretKeyAction;
  loading: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      size="lg"
      loading={loading}
      variant={action === "off" ? "destructive" : "default"}
      onPress={onPress}
    >
      {SECRET_KEY_ACTION_COPY[action].submit}
    </Button>
  );
}

function PasswordStep({
  action,
  change,
  control,
}: {
  action: SecretKeyAction;
  change: SecretKeyChange;
  control: Control<TwoFactorPasswordFormValues>;
}) {
  const { title, description } = SECRET_KEY_ACTION_COPY[action];
  const { error, changing } = change;
  return (
    <View className={change.secondFactor.request ? "hidden" : "gap-6"}>
      <View className="gap-1">
        <Text className="font-display-bold text-[28px] text-foreground tracking-[-0.6px]">
          {title}
        </Text>
        <Text className="text-muted-foreground text-sm">{description}</Text>
      </View>

      <FormLock locked={changing} className="gap-5">
        <ControlledPasswordInput
          control={control}
          name="password"
          label="Password"
          textContentType="password"
        />
      </FormLock>

      {error && (
        <FieldError variant="box" errors={[{ message: secretKeyChangeMessage(error, action) }]} />
      )}
    </View>
  );
}

/**
 * Web's secret key dialogs in one sheet: the master password, then for turning it on or rotating
 * it the new kit, saved before the change.
 */
export function SecretKeySheet({
  ref,
  change,
}: {
  ref: Ref<SecretKeySheetRef>;
  change: SecretKeyChange;
}) {
  const sheetRef = useRef<BottomSheetRef>(null);
  const [action, setAction] = useState<SecretKeyAction>("on");
  const { kit, changing, secondFactor } = change;
  const { request: secondFactorRequest } = secondFactor;
  const forKit = useHideSheetForKit(sheetRef, kit);

  const { handleSubmit, control, reset } = useForm<TwoFactorPasswordFormValues>({
    resolver: zodResolver(twoFactorPasswordFormSchema),
    defaultValues: { password: "" },
  });

  useImperativeHandle(ref, () => ({
    open: (next) => {
      setAction(next);
      change.clearError();
      reset();
      sheetRef.current?.triggerShowHide(true);
    },
  }));

  // Swiped away before the code was asked for, the change would wait on a hidden prompt.
  useEffect(() => {
    if (secondFactorRequest) sheetRef.current?.triggerShowHide(true);
  }, [secondFactorRequest]);

  const onKitSaved = () => {
    forKit.show();
    change.onKitSaved();
  };

  const onSubmit = handleSubmit(async ({ password }) => {
    if (!(await change.changeSecretKey(action, password))) {
      // Swiped away meanwhile: the failure says which kit holds, so show it.
      sheetRef.current?.triggerShowHide(true);
      return;
    }
    reset();
    sheetRef.current?.triggerShowHide(false);
    toast.success(SECRET_KEY_ACTION_COPY[action].done);
  });

  return (
    <>
      <KitDialog kit={kit} onDone={onKitSaved} />

      <BottomSheet
        ref={sheetRef}
        snapPoints={["full"]}
        // The typed password doesn't outlive the sheet.
        onDismiss={() => {
          if (forKit.hidden.current) return;
          secondFactor.cancel();
          reset();
        }}
        className="gap-6 px-6 pt-7 pb-6"
        footer={
          secondFactorRequest ? (
            <View />
          ) : (
            <SubmitButton action={action} loading={changing} onPress={onSubmit} />
          )
        }
      >
        {secondFactorRequest && (
          <SecondFactorStep
            request={secondFactorRequest}
            onSubmit={secondFactor.submit}
            onCancel={secondFactor.cancel}
          />
        )}
        <PasswordStep action={action} change={change} control={control} />
      </BottomSheet>
    </>
  );
}
