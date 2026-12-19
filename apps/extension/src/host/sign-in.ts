import { type AccountSignInSteps, type SecondFactorPrompt, signInToAccount } from "@repo/client";
import { parseSecretKey, wipe } from "@repo/crypto";

/** The popup checked the key already: an invalid one is never sent without it. */
function requireSecretKey(input: string) {
  const parsed = parseSecretKey(input);
  if (!parsed.ok) throw new Error("not a valid secret key");
  return parsed.secretKey;
}

/** `typedKey` as the popup sends it: `null` none, absent the profile's stored key (ADR 0008 D4). */
export async function signInWithTypedKey(
  steps: AccountSignInSteps,
  email: string,
  password: string,
  prompt?: SecondFactorPrompt,
  typedKey?: string | null,
): Promise<boolean> {
  const secretKey = typeof typedKey === "string" ? requireSecretKey(typedKey) : typedKey;
  try {
    return await signInToAccount(steps, email, password, prompt, undefined, secretKey);
  } finally {
    if (secretKey) wipe(secretKey);
  }
}
