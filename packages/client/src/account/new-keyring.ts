import { createKeyring } from "@repo/crypto";
import { wrapGivenAccountKeyForPassword } from "./rekey-password-keys";

/**
 * A new account's keyring, made before its registration's first request: the server's wrap of the
 * account key follows once there is an export key (ADR 0007). The caller wipes `accountKey`.
 */
export function generateAccountKeyring(recoveryKey: Uint8Array) {
  return createKeyring(async () => undefined, recoveryKey);
}

/**
 * A local vault's keyring: the account key wrapped for this device under `password`. Everything
 * else is as in an account's, so the vault can later be linked to one as it is.
 */
export function generateLocalKeyring(password: string) {
  return createKeyring((accountKey) => wrapGivenAccountKeyForPassword(password, accountKey));
}
