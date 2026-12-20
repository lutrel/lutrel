import { wipe } from "@repo/crypto";
import { secretsStore } from "@repo/store";
import { logError } from "@repo/util";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { opensPasswordWrap } from "../account/change-password";
import { chosenSecretKey } from "../account/secret-key";
import { encodeSetupCode } from "../account/setup-code";
import { SessionContext } from "../providers/SessionProvider";
import { useStore } from "../providers/StoreProvider";

export type SetupCodeError = "wrong_password" | "failed";

export const SETUP_CODE_ERROR_MESSAGES: Record<SetupCodeError, string> = {
  wrong_password: "That's not your Lutrel password.",
  failed: "The setup code couldn't be shown. Please try again.",
};

export const ADD_DEVICE_COPY = {
  label: "Add a device",
  hint: "A setup code fills in your email and secret key on a new device.",
  confirm: "Enter your password to show the setup code.",
  shown:
    "On the new device, scan this with the Lutrel app, or paste the text into the sign-in form. Your password isn't in it. Anyone with this code has your secret key, so don't save or send it.",
};

/**
 * The setup code of the unlocked linked profile (ADR 0008 D5), after the master password again.
 * Held in memory only, and dropped on `clear` and on lock.
 */
export function useSetupCode() {
  const { current, loadSecretKey, saveSecretKey } = useStore();
  const { vaultUnlocked } = useContext(SessionContext);
  const [code, setCode] = useState<string>();
  const [error, setError] = useState<SetupCodeError>();
  const [pending, setPending] = useState(false);
  // Moves on every `clear`: a request that outlived its dialog or a lock shows nothing.
  const attempt = useRef(0);

  const clear = useCallback(() => {
    attempt.current++;
    setCode(undefined);
    setError(undefined);
  }, []);

  useEffect(() => {
    if (!vaultUnlocked) clear();
  }, [vaultUnlocked, clear]);

  async function build(password: string): Promise<{ code: string } | { error: SetupCodeError }> {
    const active = current();
    const { profile, accountKeyMaterial: material } = active ?? {};
    if (!active || profile?.mode !== "linked" || !material) return { error: "failed" };
    if (!(await opensPasswordWrap(password, material))) return { error: "wrong_password" };
    const key = await chosenSecretKey({ loadSecretKey, saveSecretKey }, active.entry.profileId);
    if (!key) return { error: "failed" };
    try {
      return { code: encodeSetupCode(profile.email, key) };
    } finally {
      wipe(key);
    }
  }

  async function showSetupCode(password: string): Promise<void> {
    clear();
    const started = attempt.current;
    const epoch = secretsStore.lockEpoch;
    setPending(true);
    try {
      const result = await build(password);
      if (attempt.current !== started || secretsStore.lockEpoch !== epoch) return;
      if ("error" in result) setError(result.error);
      else setCode(result.code);
    } catch (e) {
      logError("Showing the setup code failed", e);
      setError("failed");
    } finally {
      setPending(false);
    }
  }

  return { code: vaultUnlocked ? code : undefined, error, pending, showSetupCode, clear };
}
