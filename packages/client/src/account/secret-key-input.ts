import { parseSecretKey, type SecretKey } from "@repo/crypto";
import { isSetupCode, parseSetupCode } from "./setup-code";

/** The "Secret key" field of a sign-in form (ADR 0008 D3, D4). */
export type SecretKeyChoice = "stored" | "type" | "none";

/**
 * What the field shows: the profile's stored key (masked) until the user picks otherwise or has
 * typed one; without a stored key, always the input.
 */
export function secretKeyView(
  hasStored: boolean,
  choice: SecretKeyChoice | undefined,
  input: string,
): SecretKeyChoice {
  if (!hasStored) return "type";
  return choice ?? (input ? "type" : "stored");
}

/**
 * What the sign-in gets for what the form shows: the typed text, `null` for none, `undefined` for
 * the stored key. `stored` is undefined while a profile's key is still being read.
 */
export function shownSecretKey(
  view: SecretKeyChoice,
  input: string,
  stored: boolean | undefined,
): string | null | undefined {
  if (view === "stored") return undefined;
  if (view === "none") return null;
  if (input.trim()) return input;
  return stored === undefined ? undefined : null;
}

/**
 * `shownSecretKey` as the sign-in takes it; the caller wipes a key. A typed text reaches this only
 * after `secretKeyInputError` passed it.
 */
export function submittedSecretKey(shown: string | null | undefined): SecretKey | null | undefined {
  if (typeof shown !== "string") return shown;
  const parsed = parseSecretKey(shown);
  return parsed.ok ? parsed.secretKey : undefined;
}

/** Why a typed key can't be used, checked before anything is sent; none for an empty field. */
export function secretKeyInputError(input: string): string | undefined {
  if (!input.trim()) return undefined;
  if (isSetupCode(input)) {
    // Forms split a whole code; only one for another account than the form's is left as typed.
    return parseSetupCode(input)
      ? "That setup code is for another account."
      : "That's not a complete setup code. Copy all of it.";
  }
  const parsed = parseSecretKey(input);
  if (parsed.ok) {
    parsed.secretKey.fill(0);
    return undefined;
  }
  return parsed.reason === "recovery-key"
    ? "That's your recovery key, not your secret key."
    : "That's not a valid secret key. Check it for typos.";
}

/** The one answer for an unknown email, a wrong password, a wrong key and a missing one (D3). */
export function signInRefusedDetail(sentNoKey: boolean): string {
  const refused = "Email, password or secret key is wrong.";
  return sentNoKey ? `${refused} If your account uses a secret key, enter it.` : refused;
}
