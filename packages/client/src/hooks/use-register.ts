import { normalizeEmail, type SecretKey } from "@repo/crypto";
import { useRef, useState } from "react";
import {
  RegistrationFinishFailedError,
  RegistrationStartFailedError,
  RegistrationUnconfirmedError,
  registerNewUser as registerNewUserCore,
} from "../register";
import { useTRPCClient } from "../util/trpc";

export type RegistrationError = "failed" | "unconfirmed";

/** What a failed registration leaves the kit, saved beforehand, worth; `hasSecretKey`: the kit holds one. */
export function registrationErrorMessage(error: RegistrationError, hasSecretKey: boolean): string {
  if (error === "failed")
    return hasSecretKey
      ? "The account wasn't created, so the keys you saved aren't in use yet. Please try again."
      : "The account wasn't created, so the recovery key you saved isn't in use yet. Please try again.";
  const saved = hasSecretKey
    ? "the keys you saved are its keys"
    : "the recovery key you saved is its key";
  return `We couldn't tell whether the account was created. Try signing in: if that works, ${saved}. If not, try again here.`;
}

export function useRegistration() {
  const trpc = useTRPCClient();
  const [registrationError, setRegistrationError] = useState<RegistrationError>();
  // Whether the failed attempt sent a secret key: the message is about that attempt's kit.
  const [failedWithSecretKey, setFailedWithSecretKey] = useState(false);
  // An unanswered attempt may have created the account: a later failure can't deny it.
  const unanswered = useRef<string>(undefined);
  const [unansweredFor, setUnansweredFor] = useState<string>();

  /**
   * `recoveryKey` and `secretKey`: saved by the user before this call (ADR 0008 rule 2), left to
   * the caller to wipe. Resolves whether it worked.
   */
  async function registerNewUser(
    email: string,
    password: string,
    recoveryKey: Uint8Array,
    invite?: string,
    secretKey?: SecretKey,
  ): Promise<boolean> {
    setRegistrationError(undefined);
    try {
      await registerNewUserCore(trpc, email, password, recoveryKey, invite, secretKey);
      unanswered.current = undefined;
      setUnansweredFor(undefined);
      return true;
    } catch (err) {
      if (err instanceof RegistrationUnconfirmedError) {
        unanswered.current = normalizeEmail(email);
        setUnansweredFor(unanswered.current);
      } else if (
        !(
          err instanceof RegistrationStartFailedError ||
          err instanceof RegistrationFinishFailedError
        )
      )
        throw err;
      setFailedWithSecretKey(secretKey !== undefined);
      setRegistrationError(unanswered.current === normalizeEmail(email) ? "unconfirmed" : "failed");
      return false;
    }
  }

  return {
    registerNewUser,
    registrationError,
    /** The failed attempt's message, for the kit that attempt sent. */
    registrationErrorText:
      registrationError && registrationErrorMessage(registrationError, failedWithSecretKey),
    /** An attempt for `email`'s account went unanswered: it may exist with the kit saved for it. */
    mayHaveCreated: (email: string) => unansweredFor === normalizeEmail(email),
  };
}
