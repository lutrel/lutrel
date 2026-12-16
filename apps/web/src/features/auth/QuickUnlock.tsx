import {
  signInErrorMessage,
  timed,
  useLogin,
  useSecondFactorRequest,
  useStore,
  useUnlock,
} from "@repo/client";
import { FieldError } from "@repo/ui/components/Field";
import { useCallback, useEffect, useRef, useState } from "react";
import { biometricName } from "@/lib/desktop-shell";
import { BiometricUnlockButton } from "./BiometricUnlockButton";
import SecondFactorStep from "./SecondFactorStep";
import { PasswordForm } from "./UnlockCard";

type QuickUnlockProps = {
  /** True while an unlock runs: the Touch ID prompt takes the window's focus. */
  onBusyChange: (busy: boolean) => void;
};

/** The desktop quick access panel's unlock: Touch ID or the password, nothing that leaves the panel. */
export function QuickUnlock({ onBusyChange }: QuickUnlockProps) {
  const store = useStore();
  const { clearLoginError, loginError } = useLogin();
  const secondFactor = useSecondFactorRequest();
  const { unlockLocal, unlockError, clearUnlockError } = useUnlock();
  const [loading, setLoadingState] = useState(false);
  const [biometricFailed, setBiometricFailed] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const biometrics = !!store.biometricKeyMaterial;

  // The shortcut's Enter goes straight to Touch ID; the password form focuses its own field.
  useEffect(() => {
    if (biometrics) panelRef.current?.querySelector("button")?.focus();
  }, [biometrics]);

  const setLoading = useCallback(
    (next: boolean) => {
      setLoadingState(next);
      onBusyChange(next);
    },
    [onBusyChange],
  );
  const onEdit = useCallback(() => {
    clearLoginError();
    clearUnlockError();
  }, [clearLoginError, clearUnlockError]);

  if (!store.loaded) return null;
  const { active } = store;
  const unlockable = active?.profile && active.accountKeyMaterial ? active.profile : null;
  if (!unlockable || active?.entry.demo)
    return (
      <p className="text-center text-muted-foreground text-sm">Open Lutrel to unlock a vault.</p>
    );

  const onSubmit = async (password: string) => {
    setLoading(true);
    try {
      await timed("total unlock time", () => unlockLocal(password, secondFactor.prompt));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div ref={panelRef} className="flex w-full max-w-sm flex-col gap-4">
      <p className="text-center font-semibold text-base">Unlock Lutrel</p>
      {secondFactor.request ? (
        <SecondFactorStep {...secondFactor} request={secondFactor.request} />
      ) : (
        <>
          {biometrics && !biometricFailed && (
            <BiometricUnlockButton
              loading={loading}
              setLoading={setLoading}
              onFailed={() => setBiometricFailed(true)}
            >
              {`Unlock with ${biometricName()}`}
            </BiometricUnlockButton>
          )}
          {biometricFailed && (
            <FieldError variant="box">
              Biometric unlock didn&apos;t work. Use your password instead.
            </FieldError>
          )}
          {(!biometrics || biometricFailed) && (
            <PasswordForm
              email={unlockable.mode === "linked" ? unlockable.email : undefined}
              onSubmit={onSubmit}
              error={signInErrorMessage(loginError, unlockError, unlockable.mode === "local")}
              loading={loading}
              onEdit={onEdit}
              forgotPassword={false}
            />
          )}
        </>
      )}
    </div>
  );
}
