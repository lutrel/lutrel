import { normalizeEmail } from "@repo/crypto";
import { useRef, useState } from "react";
import {
  RegistrationFinishFailedError,
  RegistrationStartFailedError,
  RegistrationUnconfirmedError,
  registerNewUser as registerNewUserCore,
} from "../register";
import { useTRPCClient } from "../util/trpc";

/** What a failed registration leaves the recovery key, saved beforehand, worth. */
export const REGISTRATION_ERROR_MESSAGES = {
  failed:
    "The account wasn't created, so the recovery key you saved isn't in use yet. Please try again.",
  unconfirmed:
    "We couldn't tell whether the account was created. Try signing in: if that works, the recovery key you saved is its key. If not, try again here.",
};

export function useRegistration() {
  const trpc = useTRPCClient();
  const [registrationError, setRegistrationError] =
    useState<keyof typeof REGISTRATION_ERROR_MESSAGES>();
  // An unanswered attempt may have created the account: a later failure can't deny it.
  const unanswered = useRef<string>(undefined);

  /** `recoveryKey`: saved by the user before this call (ADR 0008 rule 2). Resolves whether it worked. */
  async function registerNewUser(
    email: string,
    password: string,
    recoveryKey: Uint8Array,
    invite?: string,
  ): Promise<boolean> {
    setRegistrationError(undefined);
    try {
      await registerNewUserCore(trpc, email, password, recoveryKey, invite);
      return true;
    } catch (err) {
      if (err instanceof RegistrationUnconfirmedError) unanswered.current = normalizeEmail(email);
      else if (
        !(
          err instanceof RegistrationStartFailedError ||
          err instanceof RegistrationFinishFailedError
        )
      )
        throw err;
      setRegistrationError(unanswered.current === normalizeEmail(email) ? "unconfirmed" : "failed");
      return false;
    }
  }

  return { registerNewUser, registrationError };
}
