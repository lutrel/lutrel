import { zodResolver } from "@hookform/resolvers/zod";
import {
  REGISTRATION_ERROR_MESSAGES,
  usePasswordStrength,
  useRecoveryKeyFirst,
  useRegistration,
} from "@repo/client";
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
import { type Ref, useImperativeHandle, useMemo, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { Text, View } from "react-native";
import z from "zod";
import { TermsRow } from "@/components/TermsRow";
import { RecoveryKeyDialog } from "./RecoveryKeyDialog";

const credentialsSchema = z
  .object({
    email: z.email(),
    password: passwordSchema,
    confirmPassword: z.string(),
  })
  .refine((v) => v.password === v.confirmPassword, {
    path: ["confirmPassword"],
    message: "Passwords do not match",
  });

type FormValues = z.infer<typeof credentialsSchema>;

type SignUpSheetProps = {
  ref: Ref<BottomSheetRef>;
  /** Called once the account is registered, to open the sign-in sheet. */
  onSwitchToSignIn: () => void;
};

export function SignUpSheet({ ref, onSwitchToSignIn }: SignUpSheetProps) {
  const sheetRef = useRef<BottomSheetRef>(null);
  const { registerNewUser, registrationError } = useRegistration();
  const [loading, setLoading] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const keyFirst = useRecoveryKeyFirst();

  useImperativeHandle(ref, () => ({
    triggerShowHide: (show: boolean) => sheetRef.current?.triggerShowHide(show),
  }));

  const { handleSubmit, control } = useForm<FormValues>({
    resolver: zodResolver(credentialsSchema),
    defaultValues: { email: "", password: "", confirmPassword: "" },
  });

  const [email, password] = useWatch({ control, name: ["email", "password"] });
  const strengthInputs = useMemo(() => (email ? [email] : undefined), [email]);
  const strength = usePasswordStrength(password, strengthInputs);

  const register = async ({ email, password }: FormValues, recoveryKey: Uint8Array) => {
    // Back from the key dialog: errors show here.
    sheetRef.current?.triggerShowHide(true);
    setLoading(true);
    let done = false;
    try {
      done = await registerNewUser(email, password, recoveryKey);
    } finally {
      setLoading(false);
    }
    if (!done) return;
    keyFirst.discard();
    dismissThenPresent(sheetRef, onSwitchToSignIn);
  };

  // The recovery key is saved before the account is created (ADR 0008 rule 2).
  const onSubmit = (values: FormValues) => {
    const show = keyFirst.withSavedKey(values.email, (key) => void register(values, key));
    if (show) sheetRef.current?.triggerShowHide(false);
  };

  return (
    <>
      <RecoveryKeyDialog
        recoveryKey={keyFirst.shown}
        email={email}
        description="Save this recovery key before your account is created. It is the only way to recover your vault if you forget your password. It is never sent to the server."
        onDone={keyFirst.onSaved}
      />

      <BottomSheet
        ref={sheetRef}
        snapPoints={["full"]}
        className="gap-6 px-6 pt-7 pb-6"
        footer={
          <Button size="lg" disabled={!agreed} loading={loading} onPress={handleSubmit(onSubmit)}>
            Create account
          </Button>
        }
      >
        <View className="gap-1">
          <Text className="font-display-bold text-[28px] text-foreground tracking-[-0.6px]">
            Create account
          </Text>
          <Text className="text-muted-foreground text-sm">Set up your secure vault.</Text>
        </View>

        <FormLock locked={loading} className="gap-5">
          <ControlledInput
            control={control}
            name="email"
            label="Email"
            autoCapitalize="none"
            autoComplete="username"
            keyboardType="email-address"
            textContentType="emailAddress"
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

          <TermsRow checked={agreed} onChange={setAgreed} />
        </FormLock>

        {registrationError && (
          <FieldError
            variant="box"
            errors={[{ message: REGISTRATION_ERROR_MESSAGES[registrationError] }]}
          />
        )}
      </BottomSheet>
    </>
  );
}
