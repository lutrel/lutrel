import { zodResolver } from "@hookform/resolvers/zod";
import { usePasswordStrength } from "@repo/client";
import { passwordSchema } from "@repo/schema";
import {
  BottomSheet,
  type BottomSheetRef,
  Button,
  ControlledInput,
  ControlledPasswordInput,
  FieldError,
  FormLock,
  StrengthMeter,
} from "@repo/ui-native";
import { type Ref, useImperativeHandle, useMemo, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { Text, View } from "react-native";
import z from "zod";
import { TermsRow } from "@/components/TermsRow";
import type { SignInHandOff } from "../use-secret-key-field";
import { useSignUp } from "../use-sign-up";
import { RecoveryKeyDialog } from "./RecoveryKeyDialog";
import { SecretKeyOption } from "./SecretKeyOption";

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
  /** Called once the account is registered, to open the sign-in sheet with its email and key. */
  onSwitchToSignIn: (handOff: SignInHandOff) => void;
};

export function SignUpSheet({ ref, onSwitchToSignIn }: SignUpSheetProps) {
  const sheetRef = useRef<BottomSheetRef>(null);
  const [agreed, setAgreed] = useState(false);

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
  const signUp = useSignUp(sheetRef, email, onSwitchToSignIn);
  const { loading, errorMessage, submit } = signUp;

  return (
    <>
      <RecoveryKeyDialog {...signUp.dialog} email={email} />

      <BottomSheet
        ref={sheetRef}
        snapPoints={["full"]}
        className="gap-6 px-6 pt-7 pb-6"
        footer={
          <Button size="lg" disabled={!agreed} loading={loading} onPress={handleSubmit(submit)}>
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

          <SecretKeyOption {...signUp.option} />

          <TermsRow checked={agreed} onChange={setAgreed} />
        </FormLock>

        {errorMessage && <FieldError variant="box" errors={[{ message: errorMessage }]} />}
      </BottomSheet>
    </>
  );
}
