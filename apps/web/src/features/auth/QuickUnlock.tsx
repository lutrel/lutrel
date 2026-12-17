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

/** The password unlock and its errors; busy while it or Touch ID runs. */
function useQuickUnlock(onBusyChange: (busy: boolean) => void) {
  const { clearLoginError, loginError } = useLogin();
  const secondFactor = useSecondFactorRequest();
  const { unlockLocal, unlockError, clearUnlockError } = useUnlock();
  const [loading, setLoadingState] = useState(false);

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

  const onSubmit = async (password: string) => {
    setLoading(true);
    try {
      await timed("total unlock time", () => unlockLocal(password, secondFactor.prompt));
    } finally {
      setLoading(false);
    }
  };

  const errorFor = (localVault: boolean) => signInErrorMessage(loginError, unlockError, localVault);
  return { secondFactor, loading, setLoading, onEdit, onSubmit, errorFor };
}

/** The desktop quick access panel's unlock: Touch ID or the password, nothing that leaves the panel. */
export function QuickUnlock({ onBusyChange }: QuickUnlockProps) {
  const store = useStore();
  const unlock = useQuickUnlock(onBusyChange);
  const panelRef = useRef<HTMLDivElement>(null);
  const biometrics = !!store.biometricKeyMaterial;

  // The shortcut's Enter goes straight to Touch ID; the password form focuses its own field.
  useEffect(() => {
    if (biometrics) panelRef.current?.querySelector("button")?.focus();
  }, [biometrics]);

  if (!store.loaded) return null;
  const { active } = store;
  const unlockable = active?.profile && active.accountKeyMaterial ? active.profile : null;
  if (!unlockable || active?.entry.demo)
    return (
      <p className="text-center text-muted-foreground text-sm">Open Lutrel to unlock a vault.</p>
    );
  const { secondFactor } = unlock;

  return (
    <div ref={panelRef} className="flex w-full max-w-sm flex-col gap-4">
      <p className="text-center font-semibold text-base">Unlock Lutrel</p>
      {secondFactor.request ? (
        <SecondFactorStep {...secondFactor} request={secondFactor.request} />
      ) : (
        <QuickUnlockMethods
          unlock={unlock}
          biometrics={biometrics}
          email={unlockable.mode === "linked" ? unlockable.email : undefined}
          localVault={unlockable.mode === "local"}
        />
      )}
    </div>
  );
}

/** Touch ID first where set up; the password without it or once it failed. */
function QuickUnlockMethods({
  unlock,
  biometrics,
  email,
  localVault,
}: {
  unlock: ReturnType<typeof useQuickUnlock>;
  biometrics: boolean;
  email: string | undefined;
  localVault: boolean;
}) {
  const [biometricFailed, setBiometricFailed] = useState(false);
  return (
    <>
      {biometrics && !biometricFailed && (
        <BiometricUnlockButton
          loading={unlock.loading}
          setLoading={unlock.setLoading}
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
          email={email}
          onSubmit={unlock.onSubmit}
          error={unlock.errorFor(localVault)}
          loading={unlock.loading}
          onEdit={unlock.onEdit}
          forgotPassword={false}
        />
      )}
    </>
  );
}
