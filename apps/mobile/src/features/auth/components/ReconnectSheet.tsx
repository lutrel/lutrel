import { zodResolver } from "@hookform/resolvers/zod";
import {
  type ConnectResult,
  type SetupCode,
  signInRefusedDetail,
  useConnectServer,
  useSecondFactorRequest,
  useStore,
} from "@repo/client";
import { normalizeEmail } from "@repo/crypto";
import { passwordSchema } from "@repo/schema";
import {
  BottomSheet,
  type BottomSheetRef,
  Button,
  ControlledPasswordInput,
  FieldError,
  FormLock,
} from "@repo/ui-native";
import { type Ref, useCallback, useEffect, useRef, useState } from "react";
import { type UseFormWatch, useForm, useWatch } from "react-hook-form";
import { Text, View } from "react-native";
import z from "zod";
import { useSecretKeyField, useSheetOpenings } from "../use-secret-key-field";
import { SecondFactorStep } from "./SecondFactorStep";
import { SecretKeyField, secretKeySchema } from "./SecretKeyField";

const reconnectSchema = z.object({ password: passwordSchema, secretKey: secretKeySchema });

type FormValues = z.infer<typeof reconnectSchema>;

const FAILURE_MESSAGES: Record<
  Exclude<ConnectResult, "online" | "cancelled" | "rejected">,
  string
> = {
  throttled: "Too many login attempts. Please wait and try again.",
  unreachable: "Couldn't reach the server. Check your connection and try again.",
  second_factor: "The two-factor step didn't finish. Sign in again to get a new code prompt.",
};

/** Why the last attempt failed; nothing for none, or a closed code prompt. */
function ReconnectFailure({
  failure,
  sentNoKey,
}: {
  failure?: Exclude<ConnectResult, "online">;
  sentNoKey: boolean;
}) {
  if (!failure || failure === "cancelled") return null;
  const message =
    failure === "rejected" ? signInRefusedDetail(sentNoKey) : FAILURE_MESSAGES[failure];
  return <FieldError variant="box" errors={[{ message }]} />;
}

/** Empty without a linked profile, which has no stored key and no email to name. */
function linkedEmail(profile: ReturnType<typeof useStore>["profile"]) {
  return profile?.mode === "linked" ? profile.email : "";
}

function sessionEndedText(email: string) {
  return email
    ? `Your session for ${email} ended. Sign in to sync again.`
    : "Sign in to sync again.";
}

/** A connect that got online closes the sheet; any other result stays on it. */
function settleConnect(
  result: ConnectResult,
  onOnline: () => void,
  onFailure: (failure: Exclude<ConnectResult, "online">) => void,
) {
  if (result !== "online") return onFailure(result);
  onOnline();
}

/** Editing the credentials makes a shown failure stale. */
function useOnEdit(watch: UseFormWatch<FormValues>, onEdit: () => void) {
  useEffect(() => {
    const subscription = watch((_, { type }) => {
      if (type === "change") onEdit();
    });
    return () => subscription.unsubscribe();
  }, [watch, onEdit]);
}

type ReconnectSheetProps = {
  ref: Ref<BottomSheetRef>;
};

/**
 * Only attaches server auth; the vault stays unlocked as it is. Why mobile needs it: Session modes in
 * docs/architecture/auth.md.
 */
export function ReconnectSheet({ ref }: ReconnectSheetProps) {
  const sheetRef = useRef<BottomSheetRef>(null);
  const { profile } = useStore();
  // An account with two-factor on: the code step takes the form's place.
  const secondFactor = useSecondFactorRequest();
  const { request: secondFactorRequest } = secondFactor;
  const { connect } = useConnectServer(secondFactor.prompt);
  const [loading, setLoading] = useState(false);
  // Why the last attempt failed; the result is shared with any connect
  // already running (e.g. the auto-reconnect), so it's the real outcome.
  const [failure, setFailure] = useState<Exclude<ConnectResult, "online">>();

  const clearFailure = useCallback(() => setFailure(undefined), []);

  const openings = useSheetOpenings(ref, sheetRef);

  const { handleSubmit, control, watch, reset, setValue } = useForm<FormValues>({
    resolver: zodResolver(reconnectSchema),
    defaultValues: { password: "", secretKey: "" },
  });
  const typedKey = useWatch({ control, name: "secretKey" });
  const email = linkedEmail(profile);
  const secretKeyField = useSecretKeyField(email, typedKey, openings);

  useOnEdit(watch, clearFailure);

  // The email is fixed here, so only the key of a code for this account is taken.
  const fillSetupCode = (code: SetupCode) => {
    if (normalizeEmail(code.email) !== normalizeEmail(email)) return false;
    setValue("secretKey", code.secretKey, { shouldValidate: true });
    clearFailure();
    return true;
  };

  const onSubmit = async ({ password }: FormValues) => {
    setLoading(true);
    setFailure(undefined);
    try {
      const result = await secretKeyField.submit((secretKey) => connect(password, secretKey));
      settleConnect(
        result,
        () => {
          reset();
          sheetRef.current?.triggerShowHide(false);
        },
        setFailure,
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <BottomSheet
      ref={sheetRef}
      className="gap-6 px-6 pt-7 pb-6"
      onDismiss={secondFactor.cancel}
      footer={
        secondFactorRequest ? (
          <View />
        ) : (
          <Button size="lg" loading={loading} onPress={handleSubmit(onSubmit)}>
            Sign in
          </Button>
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
      <View className={secondFactorRequest ? "hidden" : "gap-6"}>
        <View className="gap-1">
          <Text className="font-display-bold text-[28px] text-foreground tracking-[-0.6px]">
            Sign in again
          </Text>
          <Text className="text-muted-foreground text-sm">{sessionEndedText(email)}</Text>
        </View>

        <FormLock locked={loading} className="gap-5">
          <ControlledPasswordInput
            control={control}
            name="password"
            label="Password"
            textContentType="password"
          />
          <SecretKeyField
            control={control}
            name="secretKey"
            state={secretKeyField}
            onSetupCode={fillSetupCode}
          />
        </FormLock>

        <ReconnectFailure failure={failure} sentNoKey={secretKeyField.sent === "empty"} />
      </View>
    </BottomSheet>
  );
}
