import { createKeyring, wrapAccountKeyForServer } from "@repo/crypto";
import { wrapGivenAccountKeyForPassword } from "./rekey-password-keys";

/** A new account's keyring: the account key wrapped for the server with the registration's export key (ADR 0007). */
export function generateAccountKeyring(exportKey: Uint8Array, recoveryKey: Uint8Array) {
  return createKeyring((accountKey) => wrapAccountKeyForServer(exportKey, accountKey), recoveryKey);
}

/**
 * A local vault's keyring: the account key wrapped for this device under `password`. Everything
 * else is as in an account's, so the vault can later be linked to one as it is.
 */
export function generateLocalKeyring(password: string) {
  return createKeyring((accountKey) => wrapGivenAccountKeyForPassword(password, accountKey));
}
