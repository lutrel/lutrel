import { zodResolver } from "@hookform/resolvers/zod";
import {
  accountProfileEntry,
  profileLabel,
  type SetupCode,
  signInErrorMessage,
  signInToAccount,
  timed,
  useLogin,
  useSecondFactorRequest,
  useStore,
  useUnlock,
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
  FieldWarning,
  FormLock,
} from "@repo/ui-native";
import { type Ref, useEffect, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { Pressable, Text, View } from "react-native";
import z from "zod";
import { type SignInSheetRef, useSecretKeyField } from "../use-secret-key-field";
import { useSignInHandOff } from "../use-sign-in-hand-off";
import { SecondFactorStep } from "./SecondFactorStep";
import { SecretKeyField, secretKeySchema } from "./SecretKeyField";
import { SetupCodeScanner } from "./SetupCodeScanner";

const credentialsSchema = z.object({
  email: z.email(),
  password: passwordSchema,
  secretKey: secretKeySchema,
});

// Unlocking a profile here has no key field: it uses the stored one.
const linkedUnlockSchema = z.object({
  email: z.email(),
  password: passwordSchema,
  secretKey: z.string(),
});

// A local vault opens with the password alone: the email isn't checked.
const localUnlockSchema = z.object({
  email: z.string(),
  password: passwordSchema,
  secretKey: z.string(),
});

type FormValues = z.infer<typeof credentialsSchema>;

function signInSchema(unlocking: boolean, localVault: boolean) {
  if (localVault) return localUnlockSchema;
  return unlocking ? linkedUnlockSchema : credentialsSchema;
}

function SheetFooter({
  step,
  submitLabel,
  loading,
  onSubmit,
  onCancelScan,
}: {
  step: "form" | "scan" | "secondFactor";
  submitLabel: string;
  loading: boolean;
  onSubmit: () => void;
  onCancelScan: () => void;
}) {
  // The code step has its own buttons.
  if (step === "secondFactor") return <View />;
  if (step === "scan") {
    return (
      <Button size="lg" variant="ghost" onPress={onCancelScan}>
        Cancel
      </Button>
    );
  }
  return (
    <Button size="lg" loading={loading} onPress={onSubmit}>
      {submitLabel}
    </Button>
  );
}

type SignInSheetProps = {
  ref: Ref<SignInSheetRef>;
  /** Opens the recovery-key flow. */
  /** `local`: the active profile is a vault on this device only (recovered there). */
  onForgotPassword: (local: boolean, email: string) => void;
};

export function SignInSheet({ ref, onForgotPassword }: SignInSheetProps) {
  const sheetRef = useRef<BottomSheetRef>(null);
  const { loginUser, clearLoginError, clearLoginErrors, loginError } = useLogin();
  // An account with two-factor on: the code step takes the form's place.
  const secondFactor = useSecondFactorRequest();
  const { request: secondFactorRequest } = secondFactor;
  const { unlock, unlockLocal, unlockByEmail, unlockError, clearUnlockError } = useUnlock();
  const [loading, setLoading] = useState(false);
  const [scanning, setScanning] = useState(false);
  const { active, profiles } = useStore();
  // "Use another account" signs in by email (ADR 0001 D2, login semantics). May flip once the profile
  // loads: the resolver is read on every render.
  const unlockable = active?.profile && active.accountKeyMaterial ? active.profile : null;
  const [otherAccount, setOtherAccount] = useState(false);
  const unlocking = unlockable !== null && !otherAccount;
  const localVault = unlocking && unlockable.mode === "local";
  const storedEmail = unlocking && unlockable.mode === "linked" ? unlockable.email : undefined;
  const activeLabel = active ? profileLabel(active.entry) : undefined;

  // The sheet may be dismissed already (sheet-first unlock): bring it back for the code.
  useEffect(() => {
    if (secondFactorRequest) sheetRef.current?.triggerShowHide(true);
  }, [secondFactorRequest]);

  const { handleSubmit, control, watch, setValue } = useForm<FormValues>({
    resolver: zodResolver(signInSchema(unlocking, localVault)),
    defaultValues: { email: "", password: "", secretKey: "" },
  });
  // Not an effect on the active profile: a recovery can change that in the hand-off's own render.
  const showUnlock = () => setOtherAccount(false);
  const handOff = useSignInHandOff(ref, sheetRef, showUnlock, (next) => {
    setOtherAccount(true);
    setValue("email", next.email);
    setValue("password", "");
    setValue("secretKey", next.secretKey ?? "");
    clearLoginErrors();
    clearUnlockError();
  });
  const [email, typedKey] = useWatch({ control, name: ["email", "secretKey"] });
  const secretKeyField = useSecretKeyField(email, typedKey, handOff.openings, handOff.noKeyFor);
  // Unlocking has no key field.
  const keySent = unlocking ? undefined : secretKeyField.sent;
  const error = signInErrorMessage(loginError, unlockError, localVault, keySent);

  // The hidden email field carries the stored account while unlocking.
  useEffect(() => {
    setValue("email", unlocking ? (storedEmail ?? "") : handOff.email);
  }, [unlocking, storedEmail, handOff.email, setValue]);

  // Editing the credentials makes a shown error stale. The throttle warning stays:
  // an edit alone does not lift the server's lock.
  useEffect(() => {
    const subscription = watch((_, { type }) => {
      if (type !== "change") return;
      clearLoginError();
      clearUnlockError();
    });
    return () => subscription.unsubscribe();
  }, [watch, clearLoginError, clearUnlockError]);

  /** A scanned or pasted setup code fills email and key. */
  const fillSetupCode = (code: SetupCode) => {
    setScanning(false);
    setValue("email", code.email);
    // Validated: an error from the last attempt would stay on the filled field.
    setValue("secretKey", code.secretKey, { shouldValidate: true });
    secretKeyField.typedFor(code.email);
    clearLoginError();
    clearUnlockError();
    return true;
  };

  const onSubmit = async ({ email, password }: FormValues) => {
    setLoading(true);
    try {
      if (unlocking) {
        // Unlocks without the server; the session follows in the background.
        // Same sheet-first dismissal as below.
        sheetRef.current?.triggerShowHide(false);
        const unlocked = await timed("total unlock time", () =>
          unlockLocal(password, secondFactor.prompt),
        );
        if (!unlocked) sheetRef.current?.triggerShowHide(true);
        return;
      }

      // Close the sheet before a vault opens: `unlock()` flips `loggedIn`, which makes the
      // root `!loggedIn` guard swap to `(app)`; dismissing the native sheet first keeps
      // its window-level gesture recogniser from lingering over the new screen.
      const known = accountProfileEntry(profiles, email);
      await secretKeyField.submit(async (secretKey) => {
        const result = await signInToAccount(
          { profiles, unlockByEmail, loginUser, unlock },
          email,
          password,
          secondFactor.prompt,
          (vaultOpening) => sheetRef.current?.triggerShowHide(!vaultOpening),
          secretKey,
        );
        // Signed in by another profile's email: what is left open is that profile's unlock.
        if (known && known.profileId !== active?.entry.profileId) showUnlock();
        return result;
      });
    } finally {
      setLoading(false);
    }
  };

  return (
    <BottomSheet
      ref={sheetRef}
      className="gap-6 px-6 pt-7 pb-6"
      // Also stops the camera: the sheet stays mounted.
      onDismiss={() => {
        setScanning(false);
        secondFactor.cancel();
      }}
      footer={
        <SheetFooter
          step={secondFactorRequest ? "secondFactor" : scanning ? "scan" : "form"}
          submitLabel={unlocking ? "Unlock" : "Sign in"}
          loading={loading}
          onSubmit={handleSubmit(onSubmit)}
          onCancelScan={() => setScanning(false)}
        />
      }
    >
      {secondFactorRequest && (
        <SecondFactorStep
          request={secondFactorRequest}
          onSubmit={secondFactor.submit}
          onCancel={secondFactor.cancel}
        />
      )}
      {scanning && <SetupCodeScanner onScan={fillSetupCode} />}
      {/* Hidden, not unmounted: the typed credentials stay for the unlock that follows. */}
      <View className={secondFactorRequest || scanning ? "hidden" : "gap-6"}>
        <View className="gap-1">
          <Text className="font-display-bold text-[28px] text-foreground tracking-[-0.6px]">
            {unlocking ? "Unlock" : "Sign in"}
          </Text>
          <Text className="text-muted-foreground text-sm">
            {localVault
              ? `${activeLabel} · no account`
              : unlocking
                ? storedEmail
                : "Welcome back to Lutrel."}
          </Text>
        </View>

        <FormLock locked={loading} className="gap-5">
          {!unlocking && (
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

          <ControlledPasswordInput
            control={control}
            name="password"
            label="Password"
            textContentType="password"
            note={
              <Pressable
                className="mt-1 self-end"
                hitSlop={8}
                onPress={() =>
                  dismissThenPresent(sheetRef, () => onForgotPassword(localVault, email))
                }
              >
                <Text className="text-muted-foreground text-xs underline">Forgot password?</Text>
              </Pressable>
            }
          />

          {!unlocking && (
            <>
              <SecretKeyField
                control={control}
                name="secretKey"
                state={secretKeyField}
                onSetupCode={fillSetupCode}
              />
              <Button
                variant="glass"
                systemImage="qrcode.viewfinder"
                onPress={() => setScanning(true)}
              >
                Scan setup code
              </Button>
            </>
          )}
        </FormLock>

        {unlockable !== null && (
          <Pressable
            className="self-center"
            hitSlop={8}
            onPress={() => {
              clearLoginErrors();
              clearUnlockError();
              setOtherAccount((other) => !other);
            }}
          >
            <Text className="text-muted-foreground text-xs underline">
              {unlocking ? "Use another account" : `Unlock ${activeLabel} instead`}
            </Text>
          </Pressable>
        )}

        {error &&
          (error.warning ? (
            <FieldWarning>
              <Text className="font-semibold">{error.title}</Text> {error.detail}
            </FieldWarning>
          ) : (
            <FieldError variant="box" errors={[{ message: `${error.title} ${error.detail}` }]} />
          ))}
      </View>
    </BottomSheet>
  );
}
