import {
  signInErrorMessage,
  signInToAccount,
  useLogin,
  useSecondFactorRequest,
  useServerHost,
  useStore,
  useUnlock,
} from "@repo/client";
import { Card, CardContent } from "@repo/ui/components/Card";
import { useCallback, useState } from "react";
import { useLocation } from "wouter";
import { authPaths } from "@/app/route-paths";
import { PageMeta } from "@/components/PageMeta";
import { useStoragePersistent } from "@/hooks/use-storage-persistent";
import AuthCardHeader from "./AuthCardHeader";
import { useAuthHome } from "./auth-home";
import type { LoginFormValues } from "./LoginForm";
import LoginForm from "./LoginForm";
import PrivateWindowNote from "./PrivateWindowNote";
import SecondFactorStep from "./SecondFactorStep";
import StepBar from "./StepBar";
import StoredAccountRow from "./StoredAccountRow";
import { useSignInHandoff } from "./sign-in-handoff";

function PrivateWindowWarning() {
  const persistent = useStoragePersistent();
  if (persistent !== false) return null;
  return (
    <PrivateWindowNote>
      This browser can&apos;t keep vaults (private window?). Your vault here is gone once you lock,
      reload or close the tab: log in again to bring it back.
    </PrivateWindowNote>
  );
}

/**
 * Log in to an account (ADR 0001 D2): the email of a profile on this device
 * unlocks that profile; another account adds one.
 */
export default function AccountLoginPage() {
  const [, navigate] = useLocation();
  const home = useAuthHome();
  const { profiles } = useStore();
  const serverHost = useServerHost();
  const { loginUser, clearLoginError, loginError } = useLogin();
  const secondFactor = useSecondFactorRequest();
  const { unlock, unlockByEmail, unlockError, clearUnlockError } = useUnlock();
  const [loading, setLoading] = useState(false);
  const [email, setEmail] = useState("");
  const [keySent, setKeySent] = useState<"sent" | "empty">("empty");
  const handoff = useSignInHandoff();

  const onLogin = async ({ password, email, secretKey }: LoginFormValues) => {
    setEmail(email);
    setKeySent(secretKey === null ? "empty" : "sent");
    setLoading(true);
    try {
      await signInToAccount(
        { profiles, unlockByEmail, loginUser, unlock },
        email,
        password,
        secondFactor.prompt,
        undefined,
        secretKey,
      );
    } finally {
      setLoading(false);
    }
  };

  const onEdit = useCallback(() => {
    clearLoginError();
    clearUnlockError();
  }, [clearLoginError, clearUnlockError]);

  return (
    <>
      <PageMeta
        title="Log in"
        description="Log in to your Lutrel account. Zero-knowledge OPAQUE login — your password never leaves this device."
        canonicalPath={authPaths.accountLogin}
      />
      <div className="flex w-full flex-col gap-4 sm:col-span-full sm:mx-auto sm:max-w-sm">
        <Card variant="plain">
          <StepBar onBack={() => navigate(home)} disabled={loading} />
          <AuthCardHeader
            title="Log in to your account"
            description={
              secondFactor.request
                ? undefined
                : "Use the email and password of your Lutrel account to bring your vault to this device."
            }
          />
          <CardContent className="flex flex-col gap-6">
            <PrivateWindowWarning />
            {secondFactor.request && (
              <>
                <StoredAccountRow email={email} detail={serverHost} />
                <SecondFactorStep {...secondFactor} request={secondFactor.request} />
              </>
            )}
            {/* Hidden, not unmounted: the typed credentials stay for the unlock that follows. */}
            <div hidden={secondFactor.request !== null}>
              <LoginForm
                onSubmit={onLogin}
                error={signInErrorMessage(loginError, unlockError, false, keySent)}
                retry={loginError === "unreachable"}
                loading={loading}
                onEdit={onEdit}
                initial={handoff}
              />
            </div>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
