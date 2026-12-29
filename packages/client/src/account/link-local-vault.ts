import { type SecretKey, sameAccountKey, wipe, wrapAccountKeyForServer } from "@repo/crypto";
import {
  type AccountKeyMaterial,
  isCompleteKeyChain,
  type MemberVault,
  type RecoveryKeySchema,
  type RecoveryWrapSchema,
} from "@repo/schema";
import { secretsStore } from "@repo/store";
import type { AppRouter } from "@repo/types";
import type { TRPCClient } from "@trpc/client";
import {
  type AccountLogin,
  type LoginSessionFn,
  LoginThrottledError,
  loginUser,
  OpaqueLoginFailedError,
  type PasswordLogin,
  type SecondFactorPrompt,
} from "../login";
import {
  RegistrationFinishFailedError,
  type RegistrationKeyring,
  RegistrationStartFailedError,
  RegistrationUnconfirmedError,
  registerAccount,
} from "../register";
import {
  isSecondFactorUnfinished,
  noSecondFactor,
  promptAgain,
  promptSince,
} from "../second-factor";
import { changeKeysInLoginSession } from "./change-password";
import { endUnusedSession } from "./end-unused-session";

export type LinkTRPCClient = Pick<TRPCClient<AppRouter>, "register" | "login" | "user">;

/**
 * The local vault can't be uploaded as it is: no personal vault, a keypair
 * that isn't in its first version, or a rotated vault missing earlier keys.
 */
export class LinkUnavailableError extends Error {
  override message = "LinkUnavailableError";
}

/**
 * The registration was refused, but the login to see whether the account exists already didn't go
 * through: it may, and linking again finishes it.
 */
export class LinkUnconfirmedError extends Error {
  override message = "LinkUnconfirmedError";
}

/** The login refused the password: the email belongs to another account. */
export class LinkRejectedError extends Error {
  override message = "LinkRejectedError";
}

/**
 * The login worked, but the account behind the email holds other keys than
 * this vault. `session` is that account's: end it, never attach it.
 */
export class LinkAccountMismatchError extends Error {
  override message = "LinkAccountMismatchError";
  readonly session: Parameters<LoginSessionFn>;

  constructor(session: Parameters<LoginSessionFn>) {
    super();
    this.session = session;
  }
}

/**
 * The account's keys were changed, but the login with them didn't go through (a code prompt
 * closed, a lock, the network): linking again finishes it.
 */
export class LinkLoginAgainError extends Error {
  override message = "LinkLoginAgainError";
}

/** A linked account's checked login: what it returned, and the session to attach. */
export type LinkedAccount = {
  info: Omit<AccountLogin, "accountKey">;
  session: Parameters<LoginSessionFn>;
  /** The account held another recovery wrap: it has the vault's now, so another key is void. */
  replacedRecovery: boolean;
  /** The link changed the account's keys, which signs out its other devices. */
  changedKeys: boolean;
};

/** What linking uploads besides the server's wrap of the account key, which the registration makes. */
export type LocalVaultKeyring = Omit<RegistrationKeyring, "userKeys"> & {
  recovery: RecoveryKeySchema;
};

/**
 * A local vault's keyring for `registerLocalVault` (ADR 0001 D9): the recovery
 * wrap + verifier made at creation (so the user's recovery key stays valid),
 * the keypair and every vault with its wrapped key, as they are. The password
 * wrap stays on the device (ADR 0007).
 */
export function localVaultKeyring(
  { userKeyPair }: Pick<AccountKeyMaterial, "userKeyPair">,
  recovery: RecoveryKeySchema,
  vaults: readonly MemberVault[],
): LocalVaultKeyring {
  // A rotated vault goes up as it is: its records' key versions need every earlier key.
  const toInput = ({ kind: _kind, role: _role, ...vault }: MemberVault) => {
    if (!isCompleteKeyChain(vault.keyVersion, vault.previousKeys)) throw new LinkUnavailableError();
    return vault;
  };

  const personal = vaults.find((v) => v.kind === "personal");
  if (!personal || userKeyPair.keyVersion !== 1) throw new LinkUnavailableError();
  const others = vaults.filter((v) => v !== personal);
  return {
    recovery,
    personalVault: toInput(personal),
    userKeyPair: { ...userKeyPair, keyVersion: 1 },
    vaults: others.length > 0 ? others.map(toInput) : undefined,
  };
}

/** Whether the server's wrap opened to `accountKey`; wipes what it opened to. */
function takeSameKey(serverAccountKey: Uint8Array | null, accountKey: Uint8Array): boolean {
  if (!serverAccountKey) return false;
  const same = sameAccountKey(serverAccountKey, accountKey);
  wipe(serverAccountKey);
  return same;
}

type FirstLogin = {
  login: PasswordLogin;
  /** Undefined only if the login attached none. */
  session: LinkedAccount["session"] | undefined;
  /** It went through without the link's key: that still has to be turned on. */
  keyless: boolean;
};

/** The registration, resolving a refusal or a lost answer instead of throwing: the login decides. */
async function registerUnlessRefused(
  trpc: LinkTRPCClient,
  email: string,
  password: string,
  { recovery, ...keyring }: LocalVaultKeyring,
  accountKey: Uint8Array,
  invite: string | undefined,
  key: SecretKey | undefined,
): Promise<Error | undefined> {
  try {
    await registerAccount(
      trpc,
      email,
      password,
      async (exportKey) => ({
        ...keyring,
        userKeys: { ...recovery, ...(await wrapAccountKeyForServer(exportKey, accountKey)) },
      }),
      invite,
      key,
    );
    return undefined;
  } catch (e) {
    if (e instanceof RegistrationStartFailedError || e instanceof RegistrationFinishFailedError)
      return e;
    throw e;
  }
}

/** Only a refused login says there is no account, and the registration failed for good. */
function failureToReport(registerFailed: Error, loginError: unknown): Error {
  if (loginError instanceof OpaqueLoginFailedError) return registerFailed;
  // Unanswered stays as it is: the caller remembers it for later attempts.
  if (registerFailed instanceof RegistrationUnconfirmedError) return registerFailed;
  return new LinkUnconfirmedError();
}

/** A password login with its session held back. */
async function heldLogin(
  trpc: LinkTRPCClient,
  email: string,
  password: string,
  key: SecretKey | undefined,
  onSecondFactor: SecondFactorPrompt | undefined,
): Promise<Pick<FirstLogin, "login" | "session">> {
  let session: FirstLogin["session"];
  const login = await loginUser(
    trpc,
    async (...params) => {
      session = params;
    },
    email,
    password,
    onSecondFactor,
    key,
  );
  return { login, session };
}

/** The login after the registration, its session held back. A refused `key` is tried once without. */
async function logInToRegistered(
  trpc: LinkTRPCClient,
  email: string,
  password: string,
  key: SecretKey | undefined,
  onSecondFactor: SecondFactorPrompt | undefined,
): Promise<FirstLogin> {
  const logIn = (withKey?: SecretKey) => heldLogin(trpc, email, password, withKey, onSecondFactor);
  try {
    return { ...(await logIn(key)), keyless: false };
  } catch (e) {
    if (!key || !(e instanceof OpaqueLoginFailedError)) throw e;
    return { ...(await logIn()), keyless: true };
  }
}

/** Field by field: the server's wrap comes back without the verifier. */
function sameRecoveryWrap(a: RecoveryWrapSchema, b: RecoveryWrapSchema): boolean {
  return (
    a.recoveryKekSalt === b.recoveryKekSalt &&
    a.encryptedAccountKeyRecovery === b.encryptedAccountKeyRecovery &&
    a.accountKeyEncryptionNonceRecovery === b.accountKeyEncryptionNonceRecovery
  );
}

/** Replaces the recovery wrap (and turns the key on) in the login's session, ending it on failure. */
async function changeAfterLogin(
  trpc: LinkTRPCClient,
  session: LinkedAccount["session"],
  account: Parameters<typeof changeKeysInLoginSession>[2],
  change: Parameters<typeof changeKeysInLoginSession>[3],
): Promise<void> {
  try {
    await changeKeysInLoginSession(trpc, session, account, change);
  } catch (e) {
    await endUnusedSession(trpc, session);
    throw e;
  }
  // The server ended this session with the change.
  wipe(session[1]);
}

type ChangedAccount = {
  email: string;
  password: string;
  key: SecretKey | undefined;
  userId: string;
  accountKey: Uint8Array;
  epoch: number;
};

/**
 * The login after a key change, which ended every session. Its own is resolved only for the same
 * account and an unlocked-since vault, and ended otherwise. Throws `LinkLoginAgainError`.
 */
async function logInAgain(
  trpc: LinkTRPCClient,
  { email, password, key, userId, accountKey, epoch }: ChangedAccount,
  onSecondFactor: SecondFactorPrompt,
): Promise<Pick<LinkedAccount, "info" | "session">> {
  const locked = () => secretsStore.lockEpoch !== epoch;
  // No request, nor a code prompt, for a vault locked since.
  if (locked()) throw new LinkLoginAgainError();
  let again: Awaited<ReturnType<typeof heldLogin>>;
  try {
    again = await heldLogin(trpc, email, password, key, promptAgain(onSecondFactor));
  } catch {
    throw new LinkLoginAgainError();
  }
  const { login, session } = again;
  const { accountKey: serverAccountKey, ...info } = login;
  const sameKey = takeSameKey(serverAccountKey, accountKey);
  if (session && sameKey && info.userId === userId && !locked()) return { info, session };
  if (session) await endUnusedSession(trpc, session);
  throw new LinkLoginAgainError();
}

/**
 * Create the server account for a local vault (ADR 0001 D9): register
 * `email` with the vault's own keyring, then log in to it. Resolves the login
 * with its session held back, for the caller to attach once the profile is
 * linked.
 *
 * Safe to repeat after an interruption: the server keeps an account that
 * exists already (registering again changes nothing, and an invite is spent
 * by then), so the login decides. It must open an account holding this
 * vault's keypair and account key; anything else is another account's.
 *
 * With `secretKey`, an account that refuses it is tried once without: a registration without a key
 * may have committed unseen. If that opens this vault's account, `secretKey` and `recovery` are
 * turned on there before this resolves (ADR 0008 D4, Linking).
 *
 * An account holding another recovery wrap than `recovery` (a local recovery since it was
 * registered) gets `recovery` before this resolves.
 *
 * Either change ends every session, so it logs in again and resolves that login.
 *
 * `accountKey`: the vault's, for the server's wrap. It is not wiped.
 *
 * `onSecondFactor` is asked for a code when the account exists already with two-factor on, and
 * for a new one (`again`) at the login after a change.
 *
 * Throws `RegistrationStartFailedError` / `RegistrationFinishFailedError`
 * (registration failed and there is no account to log in to), `LinkUnconfirmedError`,
 * `LinkRejectedError`, `LinkAccountMismatchError`, `LoginThrottledError`,
 * `SecondFactorCancelledError`, `SecondFactorExpiredError`, a login error,
 * `PasswordChangeFailedError`, `PasswordChangeUnconfirmedError` or `LinkLoginAgainError`.
 */
export async function registerLocalVault(
  trpc: LinkTRPCClient,
  email: string,
  password: string,
  { recovery, ...keyring }: LocalVaultKeyring,
  accountKey: Uint8Array,
  invite?: string,
  secretKey?: SecretKey,
  onSecondFactor: SecondFactorPrompt = noSecondFactor,
): Promise<LinkedAccount> {
  // A copy: the login runs after the registration's awaits, and a caller unmounting wipes its own.
  const key = secretKey?.slice();
  const epoch = secretsStore.lockEpoch;
  const prompt = promptSince(onSecondFactor, epoch);
  try {
    const registerFailed = await registerUnlessRefused(
      trpc,
      email,
      password,
      { recovery, ...keyring },
      accountKey,
      invite,
      key,
    );

    let first: FirstLogin;
    try {
      first = await logInToRegistered(trpc, email, password, key, prompt);
    } catch (e) {
      if (e instanceof LoginThrottledError || isSecondFactorUnfinished(e)) throw e;
      if (registerFailed) throw failureToReport(registerFailed, e);
      if (e instanceof OpaqueLoginFailedError) throw new LinkRejectedError();
      throw e;
    }
    const { login, session, keyless } = first;
    const { accountKey: serverAccountKey, ...info } = login;
    const sameKey = takeSameKey(serverAccountKey, accountKey);
    if (!session) throw new LinkRejectedError();

    // The email was taken by an account with the same password: never this vault's.
    if (!sameKey || info.userKeyPair.publicKey !== keyring.userKeyPair.publicKey)
      throw new LinkAccountMismatchError(session);

    const replacedRecovery = !sameRecoveryWrap(info.recoveryKeys, recovery);
    const changedKeys = keyless || replacedRecovery;
    if (!changedKeys) return { info, session, replacedRecovery, changedKeys };
    await changeAfterLogin(
      trpc,
      session,
      { email, password, accountKey, epoch },
      { newKey: key, recoveryKeys: recovery },
    );
    const again = await logInAgain(
      trpc,
      { email, password, key, userId: info.userId, accountKey, epoch },
      prompt,
    );
    return { ...again, replacedRecovery, changedKeys };
  } finally {
    if (key) wipe(key);
  }
}
