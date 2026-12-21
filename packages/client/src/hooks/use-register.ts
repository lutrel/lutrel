import { normalizeEmail, type SecretKey, wipe } from "@repo/crypto";
import { useRef, useState } from "react";
import {
  checkRegistration,
  RegistrationFinishFailedError,
  RegistrationStartFailedError,
  RegistrationUnconfirmedError,
  registerNewUser as registerNewUserCore,
} from "../register";
import { useTRPCClient } from "../util/trpc";

export type RegistrationError = "failed" | "unconfirmed" | "not_in_use";

/** What a failed registration leaves the kit, saved beforehand, worth; `hasSecretKey`: the kit holds one. */
export function registrationErrorMessage(error: RegistrationError, hasSecretKey: boolean): string {
  const [keys, are, them] = hasSecretKey ? ["keys", "are", "them"] : ["recovery key", "is", "it"];
  if (error === "failed")
    return `The account wasn't created, so the ${keys} you saved ${are}n't in use yet. Please try again.`;
  if (error === "not_in_use")
    return `An account with this email already exists, so the ${keys} you just saved ${are} not in use. Sign in with your existing account.`;
  return `We couldn't check whether the ${keys} you saved ${are} in use. Keep ${them} and try again here with the same password to check.`;
}

/** The first unanswered attempt's password; unset once attempts used different ones. */
type Unanswered = { account: string; password: string | undefined };

export function useRegistration() {
  const trpc = useTRPCClient();
  const [registrationError, setRegistrationError] = useState<RegistrationError>();
  // Whether the failed attempt sent a secret key: the message is about that attempt's kit.
  const [failedWithSecretKey, setFailedWithSecretKey] = useState(false);
  // An unanswered attempt may have created the account: a later failure can't deny it.
  const unanswered = useRef<Unanswered>(undefined);
  const [unansweredFor, setUnansweredFor] = useState<string>();

  function settle(next: Unanswered | undefined) {
    unanswered.current = next;
    setUnansweredFor(next?.account);
  }

  /** Records an attempt that may have created the account. */
  function leaveOpen(account: string, password: string): RegistrationError {
    const earlier = unanswered.current;
    const mixed = earlier?.account === account && earlier.password !== password;
    settle({ account, password: mixed ? undefined : password });
    return "unconfirmed";
  }

  /** Sends the registration; the error when it wasn't answered with success. */
  async function send(
    ...args: Parameters<typeof registerNewUserCore>
  ): Promise<RegistrationError | undefined> {
    const [, email, password] = args;
    try {
      await registerNewUserCore(...args);
      return undefined;
    } catch (err) {
      const account = normalizeEmail(email);
      if (err instanceof RegistrationUnconfirmedError) return leaveOpen(account, password);
      if (
        !(
          err instanceof RegistrationStartFailedError ||
          err instanceof RegistrationFinishFailedError
        )
      )
        throw err;
      return unanswered.current?.account === account ? "unconfirmed" : "failed";
    }
  }

  /** Signs in to the account just registered; the error unless it holds the saved keys. */
  async function confirm(
    email: string,
    password: string,
    recoveryKey: Uint8Array,
    secretKey: SecretKey | undefined,
  ): Promise<RegistrationError | undefined> {
    const account = normalizeEmail(email);
    const check = await checkRegistration(trpc, email, password, recoveryKey, secretKey);
    if (check === "unchecked") return leaveOpen(account, password);
    // Refused with another password than an open attempt's: that one may have made the account.
    const earlier = unanswered.current;
    if (check === "refused" && earlier?.account === account && earlier.password !== password)
      return "unconfirmed";
    settle(undefined);
    return check === "confirmed" ? undefined : "not_in_use";
  }

  /**
   * `recoveryKey` and `secretKey`: saved by the user before this call (ADR 0008 rule 2), left to
   * the caller to wipe. Resolves `done` only once signing in showed the account holds them.
   */
  async function registerNewUser(
    email: string,
    password: string,
    recoveryKey: Uint8Array,
    invite?: string,
    secretKey?: SecretKey | null,
  ): Promise<"done" | RegistrationError> {
    setRegistrationError(undefined);
    const key = secretKey ?? undefined;
    // Copies for the check, which runs after awaits: a caller unmounting wipes its own.
    const checkKeys = { recovery: recoveryKey.slice(), secret: key?.slice() };
    try {
      const error =
        (await send(trpc, email, password, recoveryKey, invite, key)) ??
        (await confirm(email, password, checkKeys.recovery, checkKeys.secret));
      if (!error) return "done";
      setFailedWithSecretKey(key !== undefined);
      setRegistrationError(error);
      return error;
    } finally {
      wipe(checkKeys.recovery);
      if (checkKeys.secret) wipe(checkKeys.secret);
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
