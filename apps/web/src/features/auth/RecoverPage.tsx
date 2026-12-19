import { zodResolver } from "@hookform/resolvers/zod";
import {
  accountProfileEntry,
  defaultRecoverySecretKeyChoice,
  profileHue,
  RECOVERY_OFFLINE_NOTE,
  type RecoverySecretKeyChoice,
  SessionContext,
  signInToAccount,
  useLogin,
  useRecovery,
  useRecoveryKeyFirst,
  useRecoverySecretKey,
  useSecondFactorRequest,
  useServerHost,
  useStore,
  useStoredSecretKey,
  useUnlock,
} from "@repo/client";
import { normalizeEmail, type SecretKey } from "@repo/crypto";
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
import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { type Control, type UseFormReturn, useWatch } from "react-hook-form";
import { useLocation, useSearchParams } from "wouter";
import { authPaths, recoverActiveSearch } from "@/app/route-paths";
import { PageMeta } from "@/components/PageMeta";
import { NewPasswordLabelAction, PasswordStrengthMeter } from "@/features/password-generation";
import AuthCardHeader from "./AuthCardHeader";
import AuthChip from "./AuthChip";
import PasswordNote from "./PasswordNote";
import RecoveryKeyDialog from "./RecoveryKeyDialog";
import RecoveryKeyInput from "./RecoveryKeyInput";
import { useRecoverEmail } from "./recover-email";
import SecondFactorStep from "./SecondFactorStep";
import StepBar from "./StepBar";
import StoredAccountRow from "./StoredAccountRow";
import { handOffSignIn } from "./sign-in-handoff";

type Step = "key" | "password";
type RecoverForm = UseFormReturn<RecoverFormValues>;
type Recovery = ReturnType<typeof useRecovery>;
type RecoveryError = Recovery["recoveryError"];
type Origin = ReturnType<typeof useRecoverOrigin>;

const COPY = {
  local: {
    keyStep: "Your recovery key opens this vault again. Then you choose a new password for it.",
    passwordStep: "It replaces the old one for this vault. Your records stay as they are.",
    newKey:
      "Save this new recovery key before your password is reset. It replaces your old one once the reset goes through, so keep the old one until then. It never leaves this device.",
  },
  account: {
    keyStep: "Your recovery key opens your vault again. Then you choose a new password for it.",
    passwordStep: "It replaces your old one on every device. Your records stay as they are.",
    newKey:
      "Save this new recovery key before your password is reset. It replaces your old one once the reset goes through, so keep the old one until then. It is never sent to the server.",
    newKeys:
      "Save these keys before your password is reset. The recovery key replaces your old one once the reset goes through, so keep the old one until then. Neither is ever sent to the server.",
  },
};

const SECRET_KEY_CHOICES: { value: RecoverySecretKeyChoice; label: string; hint: string }[] = [
  {
    value: "keep",
    label: "Keep this device's secret key",
    hint: "Your account goes on using the key this device has.",
  },
  {
    value: "new",
    label: "New secret key",
    hint: "Needed with your password to sign in on a new device.",
  },
  { value: "none", label: "No secret key", hint: "Your password alone signs you in." },
];

/** Reset a forgotten password with the recovery key, per vault kind: see docs/architecture/auth.md (recovery). */
export default function RecoverPage() {
  return useStore().loaded ? <RecoverFlow /> : null;
}

/** From the unlock screen the reset is the active profile's; taken once, since an account's reset removes its stale profile and another may become active. */
function useRecoverOrigin() {
  const [searchParams] = useSearchParams();
  const store = useStore();
  const fromUnlock = searchParams.toString() === recoverActiveSearch;
  const [origin] = useState(() => {
    const active = fromUnlock ? store.active : null;
    return {
      profile: active?.profile ?? null,
      name: active?.entry.name ?? undefined,
      hue: active ? profileHue(active.entry) : undefined,
    };
  });
  const { profile } = origin;
  return {
    ...origin,
    local: profile?.mode === "local",
    profileEmail: profile?.mode === "linked" ? profile.email : undefined,
    loginPath: fromUnlock ? authPaths.unlock : authPaths.accountLogin,
  };
}

function useRecoverForm(origin: Origin, clearRecoveryError: () => void) {
  const loginEmail = useRecoverEmail();
  const form = useForm<RecoverFormValues>({
    resolver: zodResolver(origin.local ? localRecoverFormSchema : recoverFormSchema),
    defaultValues: {
      email: origin.profileEmail ?? loginEmail,
      recoveryKey: "",
      password: "",
      confirmPassword: "",
    },
  });
  const { watch } = form;
  useEffect(() => {
    const subscription = watch((_, { name, type }) => {
      if (type === "change" && (name === "email" || name === "recoveryKey")) clearRecoveryError();
    });
    return () => subscription.unsubscribe();
  }, [watch, clearRecoveryError]);
  return form;
}

function useRecoverOffline(control: Control<RecoverFormValues>, local: boolean) {
  const store = useStore();
  const { networkOffline } = useContext(SessionContext);
  const email = useWatch({ control, name: "email" });
  return networkOffline && !local && !!accountProfileEntry(store.profiles, email ?? "");
}

/** The key step, the reset, then opening the vault with the new password. */
function useRecoverSteps(
  local: boolean,
  form: RecoverForm,
  recovery: Recovery,
  prompt: ReturnType<typeof useSecondFactorRequest>["prompt"],
) {
  const [, navigate] = useLocation();
  const store = useStore();
  const { loginUser } = useLogin();
  const { unlock, unlockLocal, unlockByEmail } = useUnlock();
  const [step, setStep] = useState<Step>("key");
  const [loading, setLoading] = useState(false);
  const keyFirst = useRecoveryKeyFirst();
  const secretKeys = useRecoverySecretKey();
  const { checkRecoveryKey, recover, recoverLocal, clearRecoveryError, savedKeysMayHold } =
    recovery;
  // An attempt that may have committed its kit keeps it: the account and choice are locked.
  const { held, setAttempt } = useHeldChoice(savedKeysMayHold);
  const secretKey = useSecretKeyChoice(local, form.control, held);
  // The account's key from the reset on, handed to the sign-in after it (ADR 0008 D7).
  const [kitSecretKey, setKitSecretKey] = useState<SecretKey | null>(null);
  const signInKey = useRef<SecretKey | null>(null);
  const { trigger, getValues, reset } = form;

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

  const openVault = async () => {
    const { email, password } = getValues();
    setLoading(true);
    let opened = false;
    try {
      opened = local
        ? await unlockLocal(password, prompt)
        : await signInToAccount(
            { profiles: store.profiles, unlockByEmail, loginUser, unlock },
            email,
            password,
            prompt,
            undefined,
            signInKey.current,
          );
    } catch (err) {
      logError("Opening the vault after the reset failed", err);
    }
    if (!opened && !local) handOffSignIn(email, signInKey.current);
    signInKey.current = null;
    secretKeys.discard();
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

  // Signing in reads the store as the reset left it, so it runs from a later render's closure.
  const [resetDone, setResetDone] = useState(false);
  const openVaultRef = useRef(openVault);
  openVaultRef.current = openVault;
  useEffect(() => {
    if (resetDone) void openVaultRef.current();
  }, [resetDone]);

  const resetPassword = async (
    { email, recoveryKey, password }: RecoverFormValues,
    newKey: Uint8Array,
    chosenKey: SecretKey | null,
  ) => {
    setLoading(true);
    let done = false;
    try {
      done = local
        ? await recoverLocal(recoveryKey, password, newKey)
        : await recover(email, recoveryKey, password, newKey, chosenKey);
    } finally {
      if (!done) setLoading(false);
    }
    if (!done) return;
    keyFirst.discard();
    signInKey.current = chosenKey;
    setResetDone(true);
  };

  // Both new keys are saved before anything commits them (ADR 0008 rule 2).
  const onReset = async (values: RecoverFormValues) => {
    if (local) {
      keyFirst.withSavedKey(values.email, (newKey) => void resetPassword(values, newKey, null));
      return;
    }
    let chosen: Awaited<ReturnType<typeof secretKeys.take>>;
    try {
      chosen = await secretKeys.take(values.email, secretKey.choice);
    } catch (err) {
      logError("Reading the stored secret key failed", err);
      toast.error("This device's secret key couldn't be read. Choose another option.");
      return;
    }
    // A kit without this key would be incomplete: draw a new one.
    if (chosen.changed) keyFirst.discard();
    setAttempt({ account: normalizeEmail(values.email), choice: secretKey.choice });
    setKitSecretKey(chosen.key);
    keyFirst.withSavedKey(values.email, (newKey) => void resetPassword(values, newKey, chosen.key));
  };

  return {
    step,
    goTo,
    loading,
    newRecoveryKey: keyFirst.shown,
    kitSecretKey,
    secretKey,
    accountLocked: !!held,
    onContinue,
    onReset,
    onKeyStored: () => {
      // The held key is wiped once the sign-in has it: the closed dialog keeps no reference.
      setKitSecretKey(null);
      keyFirst.onSaved();
    },
  };
}

type Steps = ReturnType<typeof useRecoverSteps>;

function kitDescription(local: boolean, secretKey: SecretKey | null) {
  if (local) return COPY.local.newKey;
  return secretKey ? COPY.account.newKeys : COPY.account.newKey;
}

type HeldChoice = { account: string; choice: RecoverySecretKeyChoice };

/** The last attempt's choice, held once that attempt may have committed its kit. */
function useHeldChoice(savedKeysMayHold: (email: string) => boolean) {
  const [attempt, setAttempt] = useState<HeldChoice>();
  const held = attempt && savedKeysMayHold(attempt.account) ? attempt : undefined;
  return { held, setAttempt };
}

/** The held choice, else the one picked for this account while it's offered, else the default. */
function currentChoice(
  account: string,
  stored: boolean,
  picked: HeldChoice | undefined,
  held: HeldChoice | undefined,
): RecoverySecretKeyChoice {
  if (held?.account === account) return held.choice;
  if (picked?.account === account && (stored || picked.choice !== "keep")) return picked.choice;
  return defaultRecoverySecretKeyChoice(stored);
}

/**
 * The secret key choice of an account's reset; none for a local vault (ADR 0008 D7, D8).
 * `held`: an earlier attempt's, locked since that attempt may have committed it.
 */
function useSecretKeyChoice(
  local: boolean,
  control: Control<RecoverFormValues>,
  held: HeldChoice | undefined,
) {
  const email = useWatch({ control, name: "email" }) ?? "";
  const stored = useStoredSecretKey(local ? "" : email) === true;
  // Picked for one account: another email starts from its default again.
  const [picked, setPicked] = useState<HeldChoice>();
  const account = normalizeEmail(email);
  const locked = held?.account === account;
  const choice = currentChoice(account, stored, picked, held);
  return {
    offered: !local,
    stored: stored || choice === "keep",
    choice,
    locked,
    choose: (next: RecoverySecretKeyChoice) => {
      if (!locked) setPicked({ account, choice: next });
    },
  };
}

type SecretKeyChoiceProps = ReturnType<typeof useSecretKeyChoice>;

function RecoverFlow() {
  const [, navigate] = useLocation();
  const serverHost = useServerHost();
  const origin = useRecoverOrigin();
  const { local } = origin;
  const recovery = useRecovery();
  const secondFactor = useSecondFactorRequest();
  const form = useRecoverForm(origin, recovery.clearRecoveryError);
  const steps = useRecoverSteps(local, form, recovery, secondFactor.prompt);
  const offline = useRecoverOffline(form.control, local);
  const { step } = steps;

  return (
    <>
      <PageMeta title="Reset password" noindex />
      <RecoveryKeyDialog
        recoveryKey={steps.newRecoveryKey}
        email={local ? undefined : form.getValues("email")}
        name={local ? origin.name : undefined}
        secretKey={local ? undefined : steps.kitSecretKey}
        description={kitDescription(local, steps.kitSecretKey)}
        onDone={steps.onKeyStored}
      />

      <div className="flex w-full flex-col sm:col-span-full sm:mx-auto sm:max-w-sm">
        <Card variant="plain">
          <StepBar
            onBack={step === "key" ? () => navigate(origin.loginPath) : () => steps.goTo("key")}
            step={step === "key" ? 1 : 2}
            disabled={steps.loading || steps.newRecoveryKey !== null}
          />
          <RecoverHeader step={step} local={local} secondFactor={!!secondFactor.request} />

          <CardContent>
            {secondFactor.request ? (
              <div className="flex flex-col gap-6">
                <StoredAccountRow email={form.getValues("email")} detail={serverHost} />
                <SecondFactorStep {...secondFactor} request={secondFactor.request} />
              </div>
            ) : (
              <RecoverStepForm
                steps={steps}
                form={form}
                origin={origin}
                serverHost={serverHost}
                recoveryError={recovery.recoveryError}
                errorMessage={recovery.recoveryErrorMessage}
                offline={offline}
              />
            )}
          </CardContent>
        </Card>
      </div>
    </>
  );
}

function RecoverHeader({
  step,
  local,
  secondFactor,
}: {
  step: Step;
  local: boolean;
  secondFactor: boolean;
}) {
  const copy = COPY[local ? "local" : "account"];
  if (step === "key")
    return <AuthCardHeader title="Reset your password" description={copy.keyStep} />;
  return (
    <AuthCardHeader
      title="Choose a new password"
      description={secondFactor ? undefined : copy.passwordStep}
    />
  );
}

type StepFormProps = {
  steps: Steps;
  form: RecoverForm;
  origin: Origin;
  serverHost: string;
  recoveryError: RecoveryError;
  errorMessage?: string;
  offline: boolean;
};

function RecoverStepForm({
  steps,
  form,
  origin,
  serverHost,
  recoveryError,
  errorMessage,
  offline,
}: StepFormProps) {
  const keyStep = steps.step === "key";
  return (
    <form
      onSubmit={
        keyStep
          ? (e) => {
              e.preventDefault();
              void steps.onContinue();
            }
          : form.handleSubmit(steps.onReset)
      }
    >
      <FormLock locked={steps.loading}>
        {keyStep ? (
          <KeyStep
            form={form}
            origin={origin}
            serverHost={serverHost}
            recoveryError={recoveryError}
            errorMessage={errorMessage}
            offline={offline}
            loading={steps.loading}
            emailLocked={steps.accountLocked}
          />
        ) : (
          <PasswordStep
            form={form}
            local={origin.local}
            recoveryError={recoveryError}
            errorMessage={errorMessage}
            offline={offline}
            loading={steps.loading}
            onCheckKey={() => steps.goTo("key")}
            secretKey={steps.secretKey}
          />
        )}
      </FormLock>
    </form>
  );
}

function KeyStep({
  form,
  origin,
  serverHost,
  recoveryError,
  errorMessage,
  offline,
  loading,
  emailLocked,
}: Omit<StepFormProps, "steps"> & { loading: boolean; emailLocked: boolean }) {
  const { profileEmail } = origin;
  return (
    <FieldGroup className="gap-5">
      {origin.profile ? (
        <StoredAccountRow
          email={profileEmail}
          name={origin.name}
          hue={origin.hue}
          detail={profileEmail ? `Account · ${serverHost}` : undefined}
        />
      ) : (
        <ControlledInput
          control={form.control}
          name="email"
          label="Email"
          type="email"
          autoComplete="username"
          leadingIcon={<MailIcon />}
          readOnly={emailLocked}
        />
      )}
      <RecoveryKeyField form={form} rejected={!!recoveryError} />

      {recoveryError ? (
        <FieldError variant="box">{errorMessage}</FieldError>
      ) : (
        offline && <OfflineNote />
      )}

      <SubmitButton loading={loading}>Continue</SubmitButton>
      <PasswordNote>Your recovery key never leaves this device</PasswordNote>
    </FieldGroup>
  );
}

function RecoveryKeyField({ form, rejected }: { form: RecoverForm; rejected: boolean }) {
  const keyLabelId = useId();
  const pasteRecoveryKey = async () => {
    const text = await navigator.clipboard.readText().catch(() => "");
    if (text) form.setValue("recoveryKey", text.replace(/\s+/g, ""), { shouldValidate: true });
  };

  return (
    <Controller
      control={form.control}
      name="recoveryKey"
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid || rejected}>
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
            invalid={fieldState.invalid || rejected}
          />
          {fieldState.error ? (
            <FieldError errors={[fieldState.error]} />
          ) : (
            <p className="text-muted-foreground text-xs">
              The 44 characters on your emergency kit. Spaces and line breaks don&apos;t matter.
            </p>
          )}
        </Field>
      )}
    />
  );
}

type PasswordStepProps = {
  form: RecoverForm;
  local: boolean;
  recoveryError: RecoveryError;
  errorMessage?: string;
  offline: boolean;
  loading: boolean;
  onCheckKey: () => void;
  secretKey: SecretKeyChoiceProps;
};

function keyChip(keyRejected: boolean, local: boolean) {
  if (keyRejected) return { tone: "error", detail: "Check this recovery key" } as const;
  if (local) return { tone: "success", detail: "Recovery key accepted" } as const;
  return { tone: "neutral", detail: "Recovery key" } as const;
}

function PasswordStep({
  form,
  local,
  recoveryError,
  errorMessage,
  offline,
  loading,
  onCheckKey,
  secretKey,
}: PasswordStepProps) {
  const { control, setValue } = form;
  const recoveryKey = useWatch({ control, name: "recoveryKey" });
  // A local vault's key was checked on the key step: its `failed` is the device's.
  const keyRejected = !local && recoveryError === "failed";
  const chip = keyChip(keyRejected, local);

  return (
    <FieldGroup className="gap-5">
      <AuthChip
        icon={<KeyRoundIcon />}
        tone={chip.tone}
        title={
          <span className="font-medium font-mono">
            {recoveryKey.slice(0, 7)}…{recoveryKey.slice(-5)}
          </span>
        }
        detail={chip.detail}
        onChange={onCheckKey}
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
      {secretKey.offered && <SecretKeyChoiceField {...secretKey} />}

      <ResetNotes local={local} recoveryError={recoveryError} />
      <ResetError
        recoveryError={recoveryError}
        errorMessage={errorMessage}
        keyRejected={keyRejected}
        offline={offline}
        onCheckKey={onCheckKey}
      />

      <SubmitButton loading={loading}>Reset password</SubmitButton>
      {local && <PasswordNote />}
    </FieldGroup>
  );
}

/** Recovery is a new registration, so it offers registration's secret key step (ADR 0008 D7). */
function SecretKeyChoiceField({ stored, choice, locked, choose }: SecretKeyChoiceProps) {
  const name = useId();
  const options = SECRET_KEY_CHOICES.filter((option) => stored || option.value !== "keep");
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-2 font-medium text-sm">Secret key</legend>
      {options.map((option) => (
        <label
          key={option.value}
          className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3 has-checked:border-primary"
        >
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={choice === option.value}
            onChange={() => choose(option.value)}
            disabled={locked}
            className="mt-1 accent-primary"
          />
          <span className="flex flex-col gap-0.5">
            <span className="font-medium text-sm">{option.label}</span>
            <span className="text-muted-foreground text-xs">{option.hint}</span>
          </span>
        </label>
      ))}
      {locked && (
        <p className="text-muted-foreground text-xs">
          Kept from your last attempt, which may have gone through with the keys you saved.
        </p>
      )}
    </fieldset>
  );
}

/** What the reset changes beyond the password. */
function ResetNotes({ local, recoveryError }: { local: boolean; recoveryError: RecoveryError }) {
  const store = useStore();
  if (local) {
    return (
      store.biometricKeyMaterial && (
        <Note icon={<InfoIcon className="text-primary-text" />}>
          <strong className="font-semibold">Biometric unlock is switched off.</strong> You can turn
          it on again once the vault is open.
        </Note>
      )
    );
  }
  if (recoveryError) return null;
  return (
    <>
      <Note tone="warning" icon={<TriangleAlertIcon />}>
        You&apos;ll be <strong className="font-semibold">signed out on all your devices</strong>.
        Sign in again there with the new password.
      </Note>
      <Note icon={<InfoIcon className="text-primary-text" />}>
        <strong className="font-semibold">Two-factor stays on</strong> if you use it: signing in
        still asks for a code.
      </Note>
    </>
  );
}

type ResetErrorProps = {
  recoveryError: RecoveryError;
  errorMessage?: string;
  keyRejected: boolean;
  offline: boolean;
  onCheckKey: () => void;
};

function ResetError({
  recoveryError,
  errorMessage,
  keyRejected,
  offline,
  onCheckKey,
}: ResetErrorProps) {
  if (recoveryError === "throttled") {
    return (
      <Note tone="warning" icon={<ClockIcon />}>
        {errorMessage}
      </Note>
    );
  }
  if (keyRejected) {
    return (
      <FieldError variant="box">
        <span>
          {errorMessage}{" "}
          <button
            type="button"
            onClick={onCheckKey}
            className="cursor-pointer font-semibold underline underline-offset-4"
          >
            Check the key
          </button>
        </span>
      </FieldError>
    );
  }
  if (recoveryError) {
    return <FieldError variant="box">{errorMessage}</FieldError>;
  }
  return offline && <OfflineNote />;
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
