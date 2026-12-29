import { secretsStore } from "@repo/store";

/** The user closed the second-factor prompt: no session. */
export class SecondFactorCancelledError extends Error {
  override message = "SecondFactorCancelledError";
}

/**
 * The second-factor challenge is gone (expired, or too many wrong codes): the
 * login has to start over with the password.
 */
export class SecondFactorExpiredError extends Error {
  override message = "SecondFactorExpiredError";
}

/** The login stopped at its code step (closed or ran out): the password was right, so there is an account. */
export function isSecondFactorUnfinished(e: unknown): boolean {
  return e instanceof SecondFactorCancelledError || e instanceof SecondFactorExpiredError;
}

/** Why a link asks for another code: the server takes each one only once. */
export const LINK_SECOND_CODE_NOTE =
  "Your account's keys were just updated, so you need to sign in once more. Enter a new code: the one you just used won't work again.";

/**
 * `invalid`: the last code was wrong. `again`: a link's second login, see `LINK_SECOND_CODE_NOTE`.
 * `locked`: the vault was locked since the login started.
 */
export type SecondFactorState = { invalid: boolean; again?: true; locked?: true };

/**
 * Asks the user for a second-factor code (TOTP or backup code) when the
 * account has two-factor on. Resolves the
 * code, or null when the user cancels. `cancelled`: the user cancelled after
 * handing over the code being checked, so the login stops without a session
 * whatever the server answers. `done` is called once the login is past the
 * code step (it passed, or failed for good): the prompt can close. Not after a
 * cancel: by then the prompt may be a newer login's.
 */
export type SecondFactorPrompt = {
  (state: SecondFactorState): Promise<string | null>;
  cancelled?: () => boolean;
  done?: () => void;
};

/** For logins that can't ask (a brand-new account never has two-factor on). */
export const noSecondFactor: SecondFactorPrompt = async () => null;

function withState(
  prompt: SecondFactorPrompt,
  added: () => Partial<SecondFactorState>,
): SecondFactorPrompt {
  return Object.assign((state: SecondFactorState) => prompt({ ...state, ...added() }), {
    cancelled: prompt.cancelled,
    done: prompt.done,
  });
}

/** `prompt` for a login started at `epoch` (the store's `lockEpoch`), told of a lock since. */
export function promptSince(
  prompt: SecondFactorPrompt,
  epoch = secretsStore.lockEpoch,
): SecondFactorPrompt {
  return withState(prompt, () => (secretsStore.lockEpoch === epoch ? {} : { locked: true }));
}

/** `prompt` for a link's second login. */
export function promptAgain(prompt: SecondFactorPrompt): SecondFactorPrompt {
  return withState(prompt, () => ({ again: true }));
}
