import {
  BiometricEnrollOfflineError,
  useEnrollBiometric,
  useStore,
  useTRPCClient,
} from "@repo/client";
import { secretsStore } from "@repo/store";
import { toast } from "@repo/ui";
import { logError } from "@repo/util";
import { useEffect, useState } from "react";
import { biometricSupport, isDesktopShell } from "@/lib/desktop-shell";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow, SettingsSwitch } from "./SettingsRow";

const HINT = "Open the vault with your fingerprint. Changing your fingerprints turns it off.";

/** Desktop app only: browsers offer biometric unlock right after an unlock (`BiometricEnrollPage`). */
export function TouchIdSetting() {
  return isDesktopShell() ? <TouchIdRow /> : null;
}

function TouchIdRow() {
  const store = useStore();
  const { enroll } = useEnrollBiometric();
  const trpc = useTRPCClient();
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const enrolled = store.biometricKeyMaterial !== null;

  useEffect(() => {
    let current = true;
    void biometricSupport().then((supported) => {
      if (current) setAvailable(supported);
    });
    return () => {
      current = false;
    };
  }, []);

  // Enrolled but unavailable (lid closed): still shown, so it can be turned off.
  if (!(available || enrolled)) return null;

  async function onChange(on: boolean) {
    setBusy(true);
    try {
      if (on) await enroll();
      else await turnOff();
      // Off stays off: the unlock no longer offers it.
      store.setBiometricDismissed(!on);
    } catch (e) {
      logError("Changing Touch ID unlock failed", e);
      toast.error(failureMessage(on, e));
    } finally {
      setBusy(false);
    }
  }

  /** The device key goes with the keychain item; online, the server forgets its public half too. */
  async function turnOff() {
    const material = store.biometricKeyMaterial;
    await store.forgetQuickUnlock(undefined, { keepSession: true });
    if (material?.biometricDeviceLogin === undefined || !secretsStore.hasServerSession) return;
    try {
      await trpc.user.removeDeviceCredential.mutate({ credentialId: material.credentialId });
    } catch (e) {
      logError("Removing the device credential failed", e);
    }
  }

  return (
    <SettingsGroup label="Unlock">
      <SettingsRow
        label="Unlock with Touch ID"
        hint={HINT}
        control={
          <SettingsSwitch
            checked={enrolled}
            disabled={busy || (!enrolled && !available)}
            onCheckedChange={(on) => void onChange(on)}
          />
        }
      />
    </SettingsGroup>
  );
}

function failureMessage(on: boolean, e: unknown) {
  if (!on) return "Turning off Touch ID didn't work";
  if (e instanceof BiometricEnrollOfflineError)
    return "Can't reach the server. Unlock with your password, then turn on Touch ID.";
  return "Setting up Touch ID didn't work";
}
