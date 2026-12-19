import { sameAccountKey, unwrapUserPrivateKey, unwrapVaultKey, wipe } from "@repo/crypto";
import type { MemberVault, UserKeyPair } from "@repo/schema";
import type { AccountLogin } from "../login";

/** The server's keys aren't the ones of the account key they were checked against. */
export class ServerKeyringMismatchError extends Error {
  constructor(cause?: unknown) {
    super("The server's keys don't belong to this account key", { cause });
    this.name = "ServerKeyringMismatchError";
  }
}

/** Throws unless `vaults` holds exactly one personal vault and its key opens with `accountKey`. */
export function assertOpensPersonalVault(accountKey: Uint8Array, vaults: readonly MemberVault[]) {
  const personal = vaults.filter((v) => v.kind === "personal");
  if (personal.length !== 1) throw new Error("Expected exactly one personal vault");
  wipe(unwrapVaultKey(accountKey, personal[0]!));
}

/**
 * Throws `ServerKeyringMismatchError` unless the server's keyring belongs to
 * `accountKey`: its personal vault key and keypair open with it, and so does
 * the personal vault key the device stored before (`stored`), which proves it
 * is the same account key. Checked before the server's copy replaces the
 * device's: that is the only one an offline unlock has, and a server handing
 * out garbage (or another profile's account) would lock the user out of it.
 */
export function verifyServerKeyring(
  accountKey: Uint8Array,
  { userKeyPair, vaultKeys }: { userKeyPair: UserKeyPair; vaultKeys: readonly MemberVault[] },
  stored: readonly MemberVault[] = [],
) {
  try {
    assertOpensPersonalVault(accountKey, vaultKeys);
    if (stored.length > 0) assertOpensPersonalVault(accountKey, stored);
    wipe(unwrapUserPrivateKey(accountKey, userKeyPair));
  } catch (e) {
    throw new ServerKeyringMismatchError(e);
  }
}

/**
 * Checks a reconnect's login against the unlocked `accountKey`: the server's
 * keyring (`verifyServerKeyring`) and, after a password login, that its wrap
 * opened to that same key (ADR 0007 D3). A device login gets no wrap to check.
 * Throws `ServerKeyringMismatchError`.
 */
export function verifyReconnect(
  accountKey: Uint8Array,
  login: Pick<AccountLogin, "accountKey" | "userKeyPair" | "vaultKeys">,
) {
  verifyServerKeyring(accountKey, login);
  if (login.accountKey === undefined) return;
  if (login.accountKey === null || !sameAccountKey(login.accountKey, accountKey))
    throw new ServerKeyringMismatchError();
}
