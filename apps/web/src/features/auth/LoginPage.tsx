import {
  DEMO_VAULT_NAME,
  profileHue,
  removeVaultDescription,
  signInErrorMessage,
  timed,
  useLogin,
  usePendingChangeCount,
  useSecondFactorRequest,
  useStore,
  useUnlock,
} from "@repo/client";
import { logError } from "@repo/util";
import { useCallback, useState } from "react";
import { Redirect } from "wouter";
import { authPaths } from "@/app/route-paths";
import { PageMeta } from "@/components/PageMeta";
import { useStoragePersistent } from "@/hooks/use-storage-persistent";
import DemoUnlockCard from "./DemoUnlockCard";
import PrivateWindowNote from "./PrivateWindowNote";
import SwitchVaultSheet from "./SwitchVaultSheet";
import UnlockCard from "./UnlockCard";
import { useStartDemo } from "./use-start-demo";

type Store = ReturnType<typeof useStore>;

/** The active profile, while this device holds its key material. */
function unlockableProfile(active: Store["active"]) {
  return active?.profile && active.accountKeyMaterial ? active.profile : null;
}

/** The password unlock and its errors (login and unlock alike). */
function useUnlockState() {
  const { clearLoginError, clearLoginErrors, loginError } = useLogin();
  // An account with two-factor on: the unlock card asks for the code.
  const secondFactor = useSecondFactorRequest();
  const { unlockLocal, unlockError, clearUnlockError } = useUnlock();
  const [loading, setLoading] = useState(false);

  const onUnlock = async (password: string) => {
    setLoading(true);
    try {
      await timed("total unlock time", () => unlockLocal(password, secondFactor.prompt));
    } finally {
      setLoading(false);
    }
  };

  // Stable: the form subscribes to edits with it.
  const onEdit = useCallback(() => {
    clearLoginError();
    clearUnlockError();
  }, [clearLoginError, clearUnlockError]);

  function clearErrors() {
    // Another account: the throttle warning no longer applies either.
    clearLoginErrors();
    clearUnlockError();
  }

  const errorFor = (localVault: boolean) => signInErrorMessage(loginError, unlockError, localVault);

  return { secondFactor, loading, setLoading, onUnlock, onEdit, clearErrors, errorFor };
}

type UnlockState = ReturnType<typeof useUnlockState>;

function useSwitchSheet(clearErrors: () => void) {
  const store = useStore();
  const [switching, setSwitching] = useState(false);
  const [pickFailed, setPickFailed] = useState(false);

  const openSwitch = () => {
    setPickFailed(false);
    setSwitching(true);
  };

  async function pickProfile(profileId: string) {
    clearErrors();
    setPickFailed(false);
    try {
      await store.selectProfile(profileId);
      setSwitching(false);
    } catch (e) {
      logError("Opening the profile failed", e);
      setPickFailed(true);
    }
  }

  return { switching, setSwitching, pickFailed, openSwitch, pickProfile };
}

/**
 * Unlock a profile on this device (ADR 0001 D2): the last used one opens as
 * "Unlock Lutrel"; "Switch" opens a sheet with every profile on the device
 * (`SwitchVaultSheet`), open by itself while none can be unlocked.
 */
export default function LoginPage() {
  const unlock = useUnlockState();
  const sheet = useSwitchSheet(unlock.clearErrors);
  const store = useStore();
  const demo = useStartDemo();
  const { active } = store;
  const unlockable = unlockableProfile(active);

  if (!store.loaded) return null;
  if (store.profiles.length === 0 && !demo.preparing)
    return <Redirect to={authPaths.welcome} replace />;

  return (
    <>
      <PageMeta
        title="Unlock"
        description="Unlock your Lutrel vault. Your password never leaves this device."
        canonicalPath={authPaths.unlock}
      />
      <div className="flex w-full flex-col gap-4 sm:col-span-full sm:mx-auto sm:max-w-sm">
        <CurrentVaultCard active={active} demo={demo} unlock={unlock} onSwitch={sheet.openSwitch} />
        {/*
          Always mounted, and open while nothing can be unlocked: removing the active
          profile leaves none active until the next one opens, and that must not
          close the sheet or a dialog open in it.
        */}
        <SwitchVaultSheet
          open={sheet.switching || (!unlockable && !demo.preparing)}
          onOpenChange={sheet.setSwitching}
          onPick={(profileId) => void sheet.pickProfile(profileId)}
          pickFailed={sheet.pickFailed}
        />
        <LoginPrivateWindowNote />
      </div>
    </>
  );
}

/** The demo vault (also while it's being set up), else the active vault if it can be unlocked. */
function CurrentVaultCard({
  active,
  demo,
  unlock,
  onSwitch,
}: {
  active: Store["active"];
  demo: ReturnType<typeof useStartDemo>;
  unlock: UnlockState;
  onSwitch: () => void;
}) {
  const unlockable = unlockableProfile(active);
  if ((unlockable && active?.entry.demo) || demo.preparing) {
    return (
      <DemoUnlockCard
        name={active?.entry.name ?? DEMO_VAULT_NAME}
        hue={active ? profileHue(active.entry) : undefined}
        demo={demo}
        onSwitch={onSwitch}
      />
    );
  }
  if (!unlockable || !active) return null;
  return (
    <ActiveUnlockCard
      // A picked profile starts over: password closed again if it has biometrics.
      key={active.entry.profileId}
      active={active}
      profile={unlockable}
      unlock={unlock}
      onSwitch={() => {
        unlock.clearErrors();
        onSwitch();
      }}
    />
  );
}

function ActiveUnlockCard({
  active,
  profile,
  unlock,
  onSwitch,
}: {
  active: NonNullable<Store["active"]>;
  profile: NonNullable<ReturnType<typeof unlockableProfile>>;
  unlock: UnlockState;
  onSwitch: () => void;
}) {
  const store = useStore();
  const pendingChanges = usePendingChangeCount();
  // A vault without an account: it unlocks with the password alone.
  const localVault = profile.mode === "local";

  return (
    <UnlockCard
      email={profile.mode === "linked" ? profile.email : undefined}
      name={active.entry.name}
      hue={profileHue(active.entry)}
      biometrics={!!store.biometricKeyMaterial}
      onSubmit={unlock.onUnlock}
      onSwitch={onSwitch}
      error={unlock.errorFor(localVault)}
      loading={unlock.loading}
      setLoading={unlock.setLoading}
      onEdit={unlock.onEdit}
      secondFactor={unlock.secondFactor}
      removeDescription={removeVaultDescription(!localVault, pendingChanges)}
      onRemove={() => {
        // Locked here: nothing to lock or sign out first.
        void store.removeProfile(active.entry.profileId);
      }}
    />
  );
}

function LoginPrivateWindowNote() {
  const persistent = useStoragePersistent();
  if (persistent !== false) return null;
  return (
    <PrivateWindowNote>
      This browser doesn&apos;t let Lutrel store vaults (private window?). A vault created here is
      gone once you lock, reload or close the tab.
    </PrivateWindowNote>
  );
}
