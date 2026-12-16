import { zodResolver } from "@hookform/resolvers/zod";
import {
  accountProfileEntry,
  profileHue,
  RECOVERY_ERROR_MESSAGES,
  RECOVERY_OFFLINE_NOTE,
  SessionContext,
  signInToAccount,
  useLogin,
  useRecovery,
  useSecondFactorRequest,
  useServerHost,
  useStore,
  useUnlock,
} from "@repo/client";
import { localRecoverFormSchema, type RecoverFormValues, recoverFormSchema } from "@repo/schema";
import { Controller, toast, useForm } from "@repo/ui";
import { Button } from "@repo/ui/components/Button";
import { Card, CardContent } from "@repo/ui/components/Card";
import { Field, FieldError, FieldGroup, FieldLabel } from "@repo/ui/components/Field";
import { ControlledInput } from "@repo/ui/components/form/ControlledInput";
import { ControlledPasswordInput } from "@repo/ui/components/form/ControlledPasswordInput";
import { FormLock } from "@repo/ui/components/form/FormLock";
import { Note } from "@repo/ui/components/Note";
import { Spinner } from "@repo/ui/components/Spinner";
import { logError } from "@repo/util";
import {
  ArrowRightIcon,
  CheckIcon,
  ClipboardIcon,
  ClockIcon,
  InfoIcon,
  KeyRoundIcon,
  LockIcon,
  MailIcon,
  TriangleAlertIcon,
  WifiOffIcon,
} from "lucide-react";
import { useContext, useEffect, useId, useMemo, useState } from "react";
import { type Control, useWatch } from "react-hook-form";
import { useLocation, useSearchParams } from "wouter";
import { authPaths, recoverActiveSearch } from "@/app/route-paths";
import { PageMeta } from "@/components/PageMeta";
import { NewPasswordLabelAction, PasswordStrengthMeter } from "@/features/password-generation";
import { useWarnBeforeUnload } from "@/hooks/use-warn-before-unload";
import AuthCardHeader from "./AuthCardHeader";
import AuthChip from "./AuthChip";
import PasswordNote from "./PasswordNote";
import RecoveryKeyDialog from "./RecoveryKeyDialog";
import RecoveryKeyInput from "./RecoveryKeyInput";
import { useRecoverEmail } from "./recover-email";
import SecondFactorStep from "./SecondFactorStep";
import StepBar from "./StepBar";
import StoredAccountRow from "./StoredAccountRow";

type Step = "key" | "password";

/** Reset a forgotten password with the recovery key, per vault kind: see docs/architecture/auth.md (recovery). */
export default function RecoverPage() {
  return useStore().loaded ? <RecoverFlow /> : null;
}

function RecoverFlow() {
  const [, navigate] = useLocation();
  const [searchParams] = useSearchParams();
  const store = useStore();
  const serverHost = useServerHost();
  const { networkOffline } = useContext(SessionContext);
  const fromUnlock = searchParams.toString() === recoverActiveSearch;
  // Taken once: an account's reset removes its stale profile, and another may become active.
  const [origin] = useState(() => {
    const active = fromUnlock ? store.active : null;
    return {
      profile: active?.profile ?? null,
      name: active?.entry.name ?? undefined,
      hue: active ? profileHue(active.entry) : undefined,
    };
  });
  const { profile } = origin;
  const local = profile?.mode === "local";
  const profileEmail = profile?.mode === "linked" ? profile.email : undefined;
  const loginPath = fromUnlock ? authPaths.unlock : authPaths.accountLogin;
  const loginEmail = useRecoverEmail();

  const { checkRecoveryKey, recover, recoverLocal, recoveryError, clearRecoveryError } =
    useRecovery();
  const { loginUser } = useLogin();
  const { unlock, unlockLocal, unlockByEmail } = useUnlock();
  const secondFactor = useSecondFactorRequest();

  const [step, setStep] = useState<Step>("key");
  const [loading, setLoading] = useState(false);
  const [newRecoveryKey, setNewRecoveryKey] = useState<Uint8Array | null>(null);
  const keyLabelId = useId();
  useWarnBeforeUnload(newRecoveryKey !== null);

  const { handleSubmit, control, setValue, trigger, getValues, reset, watch } =
    useForm<RecoverFormValues>({
      resolver: zodResolver(local ? localRecoverFormSchema : recoverFormSchema),
      defaultValues: {
        email: profileEmail ?? loginEmail,
        recoveryKey: "",
        password: "",
        confirmPassword: "",
      },
    });

  useEffect(() => {
    const subscription = watch((_, { name, type }) => {
      if (type === "change" && (name === "email" || name === "recoveryKey")) clearRecoveryError();
    });
    return () => subscription.unsubscribe();
  }, [watch, clearRecoveryError]);

  const email = useWatch({ control, name: "email" });
  const offline = networkOffline && !local && !!accountProfileEntry(store.profiles, email ?? "");

  const goTo = (next: Step) => {
    clearRecoveryError();
    setStep(next);
  };

  const onContinue = async () => {
    if (!(await trigger(["email", "recoveryKey"]))) return;
    setLoading(true);
    try {
      if (await checkRecoveryKey(getValues("recoveryKey"), local ? undefined : getValues("email")))
        goTo("password");
    } finally {
      setLoading(false);
    }
  };

  const onReset = async ({ email, recoveryKey, password }: RecoverFormValues) => {
    setLoading(true);
    try {
      const key = local
        ? await recoverLocal(recoveryKey, password)
        : await recover(email, recoveryKey, password);
      if (key) setNewRecoveryKey(key);
    } finally {
      setLoading(false);
    }
  };

  const openVault = async () => {
    const { email, password } = getValues();
    setLoading(true);
    let opened = false;
    try {
      opened = local
        ? await unlockLocal(password, secondFactor.prompt)
        : await signInToAccount(
            { profiles: store.profiles, unlockByEmail, loginUser, unlock },
            email,
            password,
            secondFactor.prompt,
          );
    } catch (err) {
      logError("Opening the vault after the reset failed", err);
    }
    if (opened) {
      toast.success(
        store.current()?.pendingRecovery
          ? "Password reset on this device. Your account switches to it once you're online."
          : "Password reset. Use your new password from now on.",
      );
      return;
    }
    setLoading(false);
    reset();
    toast("Password reset. Log in with your new password.");
    navigate(local ? authPaths.unlock : authPaths.accountLogin);
  };

  const pasteRecoveryKey = async () => {
    const text = await navigator.clipboard.readText().catch(() => "");
    if (text) setValue("recoveryKey", text.replace(/\s+/g, ""), { shouldValidate: true });
  };

  const recoveryKey = useWatch({ control, name: "recoveryKey" });
  // A local vault's key was checked on the key step: its `failed` is the device's.
  const keyRejected = !local && step === "password" && recoveryError === "failed";

  return (
    <>
      <PageMeta title="Reset password" noindex />
      <RecoveryKeyDialog
        recoveryKey={newRecoveryKey}
        email={local ? undefined : getValues("email")}
        name={local ? origin.name : undefined}
        description={
          local
            ? "Your password was reset and your old recovery key no longer works. Store this new key in a safe place. It is shown once and never leaves this device."
            : "Your password was reset and your old recovery key no longer works. Store this new key in a safe place. It is shown once and never sent to the server."
        }
        onDone={() => {
          setNewRecoveryKey(null);
          void openVault();
        }}
      />

      <div className="flex w-full flex-col sm:col-span-full sm:mx-auto sm:max-w-sm">
        <Card variant="plain">
          <StepBar
            onBack={step === "key" ? () => navigate(loginPath) : () => goTo("key")}
            step={step === "key" ? 1 : 2}
            disabled={loading || newRecoveryKey !== null}
          />

          {step === "key" ? (
            <AuthCardHeader
              title="Reset your password"
              description={
                local
                  ? "Your recovery key opens this vault again. Then you choose a new password for it."
                  : "Your recovery key opens your vault again. Then you choose a new password for it."
              }
            />
          ) : (
            <AuthCardHeader
              title="Choose a new password"
              description={
                secondFactor.request
                  ? undefined
                  : local
                    ? "It replaces the old one for this vault. Your records stay as they are."
                    : "It replaces your old one on every device. Your records stay as they are."
              }
            />
          )}

          <CardContent>
            {secondFactor.request ? (
              <div className="flex flex-col gap-6">
                <StoredAccountRow email={getValues("email")} detail={serverHost} />
                <SecondFactorStep {...secondFactor} request={secondFactor.request} />
              </div>
            ) : (
              <form
                onSubmit={
                  step === "key"
                    ? (e) => {
                        e.preventDefault();
                        void onContinue();
                      }
                    : handleSubmit(onReset)
                }
              >
                <FormLock locked={loading}>
                  {step === "key" ? (
                    <FieldGroup className="gap-5">
                      {profile ? (
                        <StoredAccountRow
                          email={profileEmail}
                          name={origin.name}
                          hue={origin.hue}
                          detail={profileEmail ? `Account · ${serverHost}` : undefined}
                        />
                      ) : (
                        <ControlledInput
                          control={control}
                          name="email"
                          label="Email"
                          type="email"
                          autoComplete="username"
                          leadingIcon={<MailIcon />}
                        />
                      )}
                      <Controller
                        control={control}
                        name="recoveryKey"
                        render={({ field, fieldState }) => (
                          <Field data-invalid={fieldState.invalid || !!recoveryError}>
                            <div className="flex items-baseline justify-between gap-2">
                              <FieldLabel id={keyLabelId}>Recovery key</FieldLabel>
                              <button
                                type="button"
                                onClick={pasteRecoveryKey}
                                className="flex cursor-pointer items-center gap-1 font-medium text-primary-text text-xs hover:underline"
                              >
                                <ClipboardIcon className="size-3.5" aria-hidden />
                                Paste
                              </button>
                            </div>
                            <RecoveryKeyInput
                              ref={field.ref}
                              value={field.value}
                              onChange={field.onChange}
                              onBlur={field.onBlur}
                              labelledBy={keyLabelId}
                              invalid={fieldState.invalid || !!recoveryError}
                            />
                            {fieldState.error ? (
                              <FieldError errors={[fieldState.error]} />
                            ) : (
                              <p className="text-muted-foreground text-xs">
                                The 44 characters on your emergency kit. Spaces and line breaks
                                don&apos;t matter.
                              </p>
                            )}
                          </Field>
                        )}
                      />

                      {recoveryError ? (
                        <FieldError variant="box">
                          {RECOVERY_ERROR_MESSAGES[recoveryError]}
                        </FieldError>
                      ) : (
                        offline && <OfflineNote />
                      )}

                      <SubmitButton loading={loading}>Continue</SubmitButton>
                      <PasswordNote>Your recovery key never leaves this device</PasswordNote>
                    </FieldGroup>
                  ) : (
                    <FieldGroup className="gap-5">
                      <AuthChip
                        icon={<KeyRoundIcon />}
                        tone={keyRejected ? "error" : local ? "success" : "neutral"}
                        title={
                          <span className="font-medium font-mono">
                            {recoveryKey.slice(0, 7)}…{recoveryKey.slice(-5)}
                          </span>
                        }
                        detail={
                          keyRejected
                            ? "Check this recovery key"
                            : local
                              ? "Recovery key accepted"
                              : "Recovery key"
                        }
                        onChange={() => goTo("key")}
                        disabled={loading}
                      />
                      <ControlledPasswordInput
                        control={control}
                        name="password"
                        label="New password"
                        autoComplete="new-password"
                        leadingIcon={<LockIcon />}
                        labelAction={<NewPasswordLabelAction setValue={setValue} />}
                        hint={<NewPasswordHint control={control} />}
                      />
                      <ControlledPasswordInput
                        control={control}
                        name="confirmPassword"
                        label="Confirm new password"
                        autoComplete="new-password"
                        leadingIcon={<LockIcon />}
                        hint={<PasswordsMatch control={control} />}
                      />

                      {local
                        ? store.biometricKeyMaterial && (
                            <Note icon={<InfoIcon className="text-primary-text" />}>
                              <strong className="font-semibold">
                                Biometric unlock is switched off.
                              </strong>{" "}
                              You can turn it on again once the vault is open.
                            </Note>
                          )
                        : !recoveryError && (
                            <>
                              <Note tone="warning" icon={<TriangleAlertIcon />}>
                                You&apos;ll be{" "}
                                <strong className="font-semibold">
                                  signed out on all your devices
                                </strong>
                                . Sign in again there with the new password.
                              </Note>
                              <Note icon={<InfoIcon className="text-primary-text" />}>
                                <strong className="font-semibold">Two-factor stays on</strong> if
                                you use it: signing in still asks for a code.
                              </Note>
                            </>
                          )}

                      {recoveryError === "throttled" ? (
                        <Note tone="warning" icon={<ClockIcon />}>
                          {RECOVERY_ERROR_MESSAGES.throttled}
                        </Note>
                      ) : keyRejected ? (
                        <FieldError variant="box">
                          <span>
                            {RECOVERY_ERROR_MESSAGES.failed}{" "}
                            <button
                              type="button"
                              onClick={() => goTo("key")}
                              className="cursor-pointer font-semibold underline underline-offset-4"
                            >
                              Check the key
                            </button>
                          </span>
                        </FieldError>
                      ) : recoveryError ? (
                        <FieldError variant="box">
                          {RECOVERY_ERROR_MESSAGES[recoveryError]}
                        </FieldError>
                      ) : (
                        offline && <OfflineNote />
                      )}

                      <SubmitButton loading={loading}>Reset password</SubmitButton>
                      {local && <PasswordNote />}
                    </FieldGroup>
                  )}
                </FormLock>
              </form>
            )}
          </CardContent>
        </Card>
      </div>
    </>
  );
}

function SubmitButton({ loading, children }: { loading: boolean; children: string }) {
  return (
    <Button type="submit" size="lg" className="w-full" disabled={loading}>
      {children}
      {loading ? <Spinner data-icon="inline-end" /> : <ArrowRightIcon data-icon="inline-end" />}
    </Button>
  );
}

function OfflineNote() {
  return (
    <Note icon={<WifiOffIcon className="text-primary-text" />}>
      <strong className="font-semibold">You&apos;re offline.</strong> {RECOVERY_OFFLINE_NOTE}
    </Note>
  );
}

function NewPasswordHint({ control }: { control: Control<RecoverFormValues> }) {
  const [email, password] = useWatch({ control, name: ["email", "password"] });
  const userInputs = useMemo(() => (email ? [email] : undefined), [email]);
  return <PasswordStrengthMeter password={password ?? ""} userInputs={userInputs} />;
}

function PasswordsMatch({ control }: { control: Control<RecoverFormValues> }) {
  const [password, confirmPassword] = useWatch({ control, name: ["password", "confirmPassword"] });
  if (!confirmPassword || password !== confirmPassword) return null;

  return (
    <p className="flex items-center gap-1.5 text-[#047857] text-xs dark:text-strength-very-strong">
      <CheckIcon className="size-3.5" aria-hidden />
      Passwords match
    </p>
  );
}
