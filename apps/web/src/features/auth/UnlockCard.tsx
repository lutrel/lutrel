import { zodResolver } from "@hookform/resolvers/zod";
import type { SignInErrorMessage } from "@repo/client";
import { passwordSchema } from "@repo/schema";
import { useForm } from "@repo/ui";
import RemoveDialog from "@repo/ui/complex-components/RemoveDialog";
import { Button } from "@repo/ui/components/Button";
import { Card, CardContent } from "@repo/ui/components/Card";
import { FieldError, FieldGroup } from "@repo/ui/components/Field";
import { ControlledPasswordInput } from "@repo/ui/components/form/ControlledPasswordInput";
import { FormLock } from "@repo/ui/components/form/FormLock";
import { Spinner } from "@repo/ui/components/Spinner";
import { ArrowRightIcon, LockIcon, TrashIcon } from "lucide-react";
import { useEffect, useState } from "react";
import z from "zod";
import { authPaths } from "@/app/route-paths";
import { biometricName } from "@/lib/desktop-shell";
import AuthCardHeader from "./AuthCardHeader";
import AuthTextLink from "./AuthTextLink";
import { BiometricUnlockButton } from "./BiometricUnlockButton";
import SecondFactorStep, { type SecondFactor } from "./SecondFactorStep";
import SignInError from "./SignInError";
import StoredAccountRow from "./StoredAccountRow";
import { SignedOutNote } from "./signed-out";
import { useFormEdit } from "./use-form-edit";

const unlockSchema = z.object({ password: passwordSchema });
type UnlockFormValues = z.infer<typeof unlockSchema>;

type UnlockCardProps = {
  /** Omitted for a vault without an account. */
  email?: string;
  name?: string | null;
  /** The avatar's colour, see `ProfileAvatar`. */
  hue?: number;
  biometrics: boolean;
  onSubmit: (password: string) => Promise<void>;
  onSwitch: () => void;
  error?: SignInErrorMessage;
  loading: boolean;
  setLoading: (loading: boolean) => void;
  /** The user edited the password — a shown error no longer applies. */
  onEdit: () => void;
  secondFactor: SecondFactor;
  removeDescription: string;
  onRemove: () => void;
};

/** "Unlock Lutrel": the last used vault, opened with biometrics or its password. */
export default function UnlockCard({
  email,
  name,
  hue,
  biometrics,
  onSubmit,
  onSwitch,
  error,
  loading,
  setLoading,
  onEdit,
  secondFactor,
  removeDescription,
  onRemove,
}: UnlockCardProps) {
  const challenged = secondFactor.request !== null;

  return (
    <Card variant="plain">
      <AuthCardHeader title="Unlock Lutrel" />

      <CardContent className="flex flex-col gap-6">
        {/* On a phone the vault sits at the same height with or without the note. */}
        <div className="empty:hidden [@media(min-height:44rem)]:max-sm:min-h-19 [@media(min-height:44rem)]:max-sm:empty:block">
          <SignedOutNote />
        </div>

        <StoredAccountRow
          email={email}
          name={name}
          hue={hue}
          onSwitch={challenged ? undefined : onSwitch}
        />

        {secondFactor.request && (
          <SecondFactorStep {...secondFactor} request={secondFactor.request} />
        )}

        {/* Hidden, not unmounted: the typed password stays for the unlock that follows. */}
        <div hidden={challenged} className="flex flex-col gap-4">
          <UnlockMethods
            email={email}
            biometrics={biometrics}
            onSubmit={onSubmit}
            error={error}
            loading={loading}
            setLoading={setLoading}
            onEdit={onEdit}
          />
        </div>

        {!challenged && <RemoveVaultButton description={removeDescription} onRemove={onRemove} />}
      </CardContent>
    </Card>
  );
}

/** Biometrics first where set up; the password once asked for or once biometrics failed. */
function UnlockMethods({
  email,
  biometrics,
  onSubmit,
  error,
  loading,
  setLoading,
  onEdit,
}: Pick<
  UnlockCardProps,
  "email" | "biometrics" | "onSubmit" | "error" | "loading" | "setLoading" | "onEdit"
>) {
  const [passwordOpen, setPasswordOpen] = useState(!biometrics);
  const [biometricFailed, setBiometricFailed] = useState(false);

  return (
    <>
      {biometrics && (
        <BiometricUnlockButton
          loading={loading}
          setLoading={setLoading}
          variant={passwordOpen ? "outline" : "default"}
          onFailed={() => {
            setBiometricFailed(true);
            setPasswordOpen(true);
          }}
        >
          {biometricFailed ? `Try ${biometricName()} again` : `Unlock with ${biometricName()}`}
        </BiometricUnlockButton>
      )}
      {biometricFailed && (
        <FieldError variant="box">
          Biometric unlock didn&apos;t work. Use your password instead.
        </FieldError>
      )}
      {passwordOpen ? (
        <PasswordForm
          email={email}
          onSubmit={onSubmit}
          error={error}
          loading={loading}
          onEdit={onEdit}
        />
      ) : (
        <Button
          type="button"
          variant="outline"
          size="lg"
          className="w-full"
          onClick={() => setPasswordOpen(true)}
        >
          <LockIcon data-icon="inline-start" />
          Use password
        </Button>
      )}
    </>
  );
}

function RemoveVaultButton({
  description,
  onRemove,
}: {
  description: string;
  onRemove: () => void;
}) {
  return (
    <RemoveDialog
      title="Remove vault"
      description={description}
      removeTitle="Remove vault"
      onRemove={onRemove}
    >
      <button
        type="button"
        className="mx-auto flex cursor-pointer items-center gap-1.5 text-muted-foreground text-xs hover:text-foreground"
      >
        <TrashIcon className="size-3.5" aria-hidden />
        Remove vault from this device
      </button>
    </RemoveDialog>
  );
}

export function PasswordForm({
  email,
  onSubmit,
  error,
  loading,
  onEdit,
  forgotPassword = true,
}: {
  email?: string;
  onSubmit: (password: string) => Promise<void>;
  error?: SignInErrorMessage;
  loading: boolean;
  onEdit: () => void;
  /** Off in the desktop quick access panel: recovery needs the full window. */
  forgotPassword?: boolean;
}) {
  const { handleSubmit, control, watch, setFocus } = useForm<UnlockFormValues>({
    resolver: zodResolver(unlockSchema),
    defaultValues: { password: "" },
  });

  useEffect(() => setFocus("password"), [setFocus]);

  useFormEdit(watch, onEdit);

  return (
    <form onSubmit={handleSubmit(({ password }) => onSubmit(password))}>
      <FormLock locked={loading}>
        <FieldGroup className="gap-4">
          {/* For password managers: which account this password belongs to. */}
          {email && (
            <input
              type="email"
              name="email"
              autoComplete="username"
              value={email}
              readOnly
              hidden
            />
          )}
          <ControlledPasswordInput
            control={control}
            name="password"
            label="Password"
            autoComplete="current-password"
            leadingIcon={<LockIcon />}
            labelAction={
              forgotPassword && (
                <AuthTextLink href={authPaths.recoverActive} tone="muted">
                  Forgot password?
                </AuthTextLink>
              )
            }
          />
          <SignInError error={error} />
          <Button type="submit" size="lg" className="w-full" disabled={loading}>
            Unlock
            {loading ? (
              <Spinner data-icon="inline-end" />
            ) : (
              <ArrowRightIcon data-icon="inline-end" />
            )}
          </Button>
        </FieldGroup>
      </FormLock>
    </form>
  );
}
