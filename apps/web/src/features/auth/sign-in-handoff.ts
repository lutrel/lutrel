import { formatSecretKey, type SecretKey, wipe } from "@repo/crypto";
import { useEffect, useState } from "react";

/** What a recovery hands the sign-in after it (ADR 0008 D7); `secretKey` as shown, `null` none. */
export type SignInHandoff = { email: string; secretKey: string | null };

// In memory only: never in the URL, and not in history state, which the browser keeps on disk.
let held: { email: string; secretKey: SecretKey | null } | undefined;

/** Kept for the next account login page; takes a copy of the key. */
export function handOffSignIn(email: string, secretKey: SecretKey | null) {
  clearSignInHandoff();
  held = { email, secretKey: secretKey?.slice() ?? null };
}

export function peekSignInHandoff(): SignInHandoff | undefined {
  return (
    held && { email: held.email, secretKey: held.secretKey && formatSecretKey(held.secretKey) }
  );
}

export function clearSignInHandoff() {
  if (held?.secretKey) wipe(held.secretKey);
  held = undefined;
}

/** The handoff for the page that signs in, read once and dropped when it unmounts. */
export function useSignInHandoff(): SignInHandoff | undefined {
  const [handoff] = useState(peekSignInHandoff);
  useEffect(() => clearSignInHandoff, []);
  return handoff;
}
