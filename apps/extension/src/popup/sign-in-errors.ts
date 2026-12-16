import type { SignInError } from "../shared/protocol";

export const SIGN_IN_ERRORS: Record<SignInError, string> = {
  credentials: "Wrong email or password.",
  unreachable: "Can't reach the server.",
  throttled: "Too many attempts. Wait and try again.",
  second_factor_expired: "The two-factor step timed out. Try again.",
  second_factor_required: "Enter the code from your authenticator app.",
  second_factor_invalid: "That code didn't work.",
  failed: "That didn't work. Check your password.",
  wrong_account: "Can't add an account offline.",
};

/** The account wants a two-factor code (none sent, or a wrong one). */
export const asksForCode = (error: SignInError | undefined) =>
  error === "second_factor_required" || error === "second_factor_invalid";
