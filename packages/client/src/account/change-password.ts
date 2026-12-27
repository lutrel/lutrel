import { normalizeEmail, type SecretKey, wipe, wrapAccountKeyForServer } from "@repo/crypto";
import type { AccountKeyMaterial, RecoveryKeySchema, ServerKeyWrap } from "@repo/schema";
import { secretsStore } from "@repo/store";
import type { AppRouter } from "@repo/types";
import type { TRPCClient } from "@trpc/client";
import {
  type LoginSessionFn,
  LoginThrottledError,
  type LoginTRPCClient,
  loginUser,
  noSecondFactor,
  OpaqueLoginFailedError,
  SecondFactorCancelledError,
  SecondFactorExpiredError,
  type SecondFactorPrompt,
} from "../login";
import { opaqueInputFor, registerOpaque } from "../opaque";
import { wrapRecovery } from "../recover";
import { unwrapAccountKeyWithPassword } from "../util/derive-password-kek";
import { endServerSession } from "../util/end-server-session";
import { isServerAnswer, isThrottled } from "../util/trpc-errors";
import { HeldSession, type SessionParams } from "./held-session";
import { wrapAccountKeyForPassword } from "./rekey-password-keys";

export type PasswordChangeTRPCClient = Pick<TRPCClient<AppRouter>, "login" | "user">;

/** The current password is wrong. */
export class WrongPasswordError extends Error {
  override message = "WrongPasswordError";
}

/** What the user can act on when a password-gated change's fresh login fails (`freshLogin`). */
export function freshLoginError(
  e: unknown,
): "wrong_password" | "throttled" | "second_factor" | undefined {
  if (e instanceof WrongPasswordError) return "wrong_password";
  if (e instanceof LoginThrottledError) return "throttled";
  if (e instanceof SecondFactorCancelledError || e instanceof SecondFactorExpiredError)
    return "second_factor";
  return undefined;
}

/** The server couldn't be reached or refused the change; nothing changed on it. */
export class PasswordChangeFailedError extends Error {
  override message = "PasswordChangeFailedError";
}

/**
 * The change was sent, but no answer came back (network): the server may have
 * taken it. Only a login can tell; `material` is what to store if it did (none: the password stayed).
 */
export class PasswordChangeUnconfirmedError extends Error {
  override message = "PasswordChangeUnconfirmedError";
  readonly material: AccountKeyMaterial | undefined;

  constructor(material?: AccountKeyMaterial) {
    super();
    this.material = material;
  }
}

/** Whether `password` opens the stored password wrap of the account key. */
export async function opensPasswordWrap(
  password: string,
  material: AccountKeyMaterial,
): Promise<boolean> {
  try {
    wipe(await unwrapAccountKeyWithPassword(password, material));
    return true;
  } catch {
    return false;
  }
}

/**
 * Change the master password of a `local` profile (ADR 0001 D10): the device
 * holds the only key set, so this is a rewrap of the unlocked account key
 * under the new password. The recovery wrap, the vault keys and the keypair
 * stay as they are. Needs the unlocked vault.
 *
 * Throws `WrongPasswordError` when `currentPassword` doesn't open `material`.
 * @returns the material to store in place of `material`
 */
export async function changeLocalPassword(
  material: AccountKeyMaterial,
  currentPassword: string,
  newPassword: string,
): Promise<AccountKeyMaterial> {
  if (!(await opensPasswordWrap(currentPassword, material))) throw new WrongPasswordError();
  const passwordWrap = await wrapAccountKeyForPassword(newPassword);
  return { ...passwordWrap, userKeyPair: material.userKeyPair };
}

/**
 * The fresh login's session is attached only once it is known to be `account.userId`'s; the flow:
 * see docs/architecture/auth.md (Password change).
 *
 * Throws `WrongPasswordError`, `LoginThrottledError`, a second-factor error
 * (see `freshLogin`), `PasswordChangeFailedError` (nothing changed on the server) or
 * `PasswordChangeUnconfirmedError` (the last request got no answer: the server
 * may have taken it).
 *
 * `beforeLogin` runs before the fresh login, which ends the current session: from there on the
 * session may be ended or revoked (`finishPasswordChange` revokes every one).
 *
 * @returns the material to store in place of `material`
 */
export async function changeAccountPassword(
  trpc: PasswordChangeTRPCClient,
  attach: LoginSessionFn,
  account: { email: string; userId: string },
  material: AccountKeyMaterial,
  currentPassword: string,
  newPassword: string,
  onSecondFactor?: SecondFactorPrompt,
  beforeLogin: () => Promise<void> = async () => {},
  secretKey?: SecretKey,
): Promise<AccountKeyMaterial> {
  const changed = await changeOnServer(
    trpc,
    attach,
    account,
    currentPassword,
    {
      newPassword,
      currentKey: secretKey ?? null,
      newKey: secretKey ?? null,
      deviceWrap: async () => ({
        ...(await wrapAccountKeyForPassword(newPassword)),
        userKeyPair: material.userKeyPair,
      }),
    },
    onSecondFactor,
    beforeLogin,
  );
  return changed as AccountKeyMaterial;
}

/** Turning the secret key on, rotating it or turning it off (ADR 0008 D6). */
export type SecretKeyChange = {
  /** The key the account has now (`null`: none): the fresh login's. */
  currentKey: SecretKey | null;
  /** The key the account gets (`null`: none). */
  newKey: SecretKey | null;
  /** On and rotate: a new recovery key, whose wrap and verifier replace the account's. */
  recoveryKey?: Uint8Array;
};

/**
 * A password change with the same password: a new OPAQUE record derived with `change.newKey`, the
 * server's wrap and, with `change.recoveryKey`, a new recovery wrap + verifier. The device's password
 * wrap stays. The caller has the user save the kit first (ADR 0008 rule 2). Throws as
 * `changeAccountPassword`; `PasswordChangeUnconfirmedError` carries no material.
 */
export async function changeAccountSecretKey(
  trpc: PasswordChangeTRPCClient,
  attach: LoginSessionFn,
  account: { email: string; userId: string },
  password: string,
  change: SecretKeyChange,
  onSecondFactor?: SecondFactorPrompt,
  beforeLogin: () => Promise<void> = async () => {},
): Promise<void> {
  await changeOnServer(
    trpc,
    attach,
    account,
    password,
    { ...change, newPassword: password },
    onSecondFactor,
    beforeLogin,
  );
}

/**
 * Replace the recovery wrap within the session a password login just returned, with `newKey` turned
 * or kept on (ADR 0008 D4, Linking). The server ends every session with the change, this one
 * included: log in again. A copy of `session`'s key signs the requests and is detached again; the
 * key stays the caller's. `epoch`: the store's `lockEpoch` when the link started.
 *
 * Throws `LoginThrottledError`, `PasswordChangeFailedError` or `PasswordChangeUnconfirmedError`.
 */
export async function changeKeysInLoginSession(
  trpc: PasswordChangeTRPCClient,
  [sessionId, sessionKey, authSalt]: SessionParams,
  {
    email,
    password,
    accountKey,
    epoch,
  }: { email: string; password: string; accountKey: Uint8Array; epoch: number },
  { newKey, recoveryKeys }: { newKey: SecretKey | undefined; recoveryKeys: RecoveryKeySchema },
): Promise<void> {
  // Never into a vault locked or switched since, nor over another session.
  if (secretsStore.lockEpoch !== epoch || secretsStore.hasServerSession)
    throw new PasswordChangeFailedError();
  const isAttached = () => secretsStore.sessionId === sessionId;
  try {
    await secretsStore.unlockSession(sessionId, sessionKey.slice(), authSalt);
    // A lock while deriving attaches nothing.
    if (!isAttached()) throw new PasswordChangeFailedError();
    await sendChange(trpc, normalizeEmail(email), {
      newPassword: password,
      newKey,
      recoveryKeys,
      // The caller's account key, not the store's: the vault may be locked or switched by now.
      wrapForServer: (exportKey) => wrapAccountKeyForServer(exportKey, accountKey),
    });
  } finally {
    if (isAttached()) secretsStore.detachServer();
  }
}

type ServerChange = SecretKeyChange & {
  newPassword: string;
  /** The device's new password wrap, made before `finishPasswordChange`; none when the password stays. */
  deviceWrap?: () => Promise<AccountKeyMaterial>;
};

/** What `finishPasswordChange` replaces, and how its server wrap is made. */
type SentChange = Pick<ServerChange, "newPassword" | "deviceWrap"> & {
  newKey: SecretKey | undefined;
  wrapForServer: (exportKey: Uint8Array) => Promise<ServerKeyWrap>;
  recoveryKeys?: RecoveryKeySchema;
};

async function changeOnServer(
  trpc: PasswordChangeTRPCClient,
  attach: LoginSessionFn,
  account: { email: string; userId: string },
  currentPassword: string,
  { newPassword, currentKey, newKey, recoveryKey, deviceWrap }: ServerChange,
  onSecondFactor: SecondFactorPrompt | undefined,
  beforeLogin: () => Promise<void>,
): Promise<AccountKeyMaterial | undefined> {
  // Copies: they are used after awaits, and a caller unmounting wipes its own.
  const oldKey = currentKey?.slice();
  const nextKey = newKey?.slice();
  const nextRecoveryKey = recoveryKey?.slice();
  try {
    const email = normalizeEmail(account.email);
    await beforeLogin();
    await freshLogin(
      trpc,
      attach,
      { ...account, email },
      currentPassword,
      PasswordChangeFailedError,
      onSecondFactor,
      oldKey,
    );

    return await sendChange(trpc, email, {
      newPassword,
      newKey: nextKey,
      deviceWrap,
      wrapForServer: (exportKey) => secretsStore.wrapAccountKeyForServer(exportKey),
      recoveryKeys: nextRecoveryKey ? await newRecoveryKeys(nextRecoveryKey) : undefined,
    });
  } finally {
    for (const key of [oldKey, nextKey, nextRecoveryKey]) if (key) wipe(key);
  }
}

/** The new OPAQUE record and wraps, on a fresh session. */
async function sendChange(
  trpc: PasswordChangeTRPCClient,
  email: string,
  { newPassword, newKey, deviceWrap, wrapForServer, recoveryKeys }: SentChange,
): Promise<AccountKeyMaterial | undefined> {
  const {
    reply: { attemptId },
    registrationRecord,
    exportKey,
  } = await registerOpaque(
    await opaqueInputFor(newPassword, email, newKey),
    email,
    (registrationRequest) =>
      callServer(() => trpc.user.startPasswordChange.mutate({ email, registrationRequest })),
    () => new PasswordChangeFailedError(),
  );

  let serverKeyWrap: ServerKeyWrap;
  try {
    serverKeyWrap = await wrapForServer(exportKey);
  } finally {
    wipe(exportKey);
  }
  const changed = await deviceWrap?.();
  try {
    await trpc.user.finishPasswordChange.mutate({
      attemptId,
      registrationRecord,
      serverKeyWrap,
      ...(recoveryKeys && { recoveryKeys }),
    });
  } catch (e) {
    if (isThrottled(e)) throw new LoginThrottledError();
    if (!isServerAnswer(e)) throw new PasswordChangeUnconfirmedError(changed);
    throw new PasswordChangeFailedError();
  }
  return changed;
}

async function newRecoveryKeys(recoveryKey: Uint8Array): Promise<RecoveryKeySchema> {
  const accountKey = secretsStore.exportAccountKey();
  try {
    return await wrapRecovery(accountKey, recoveryKey);
  } finally {
    wipe(accountKey);
  }
}

/**
 * A fresh OPAQUE login with the account's password (the server's proof that it
 * is still known, `freshAuthProcedure`). Its session is attached with
 * `attach` once it is known to be `account.userId`'s; the session it replaces
 * is ended first (best-effort), so a change that fails later leaves none behind.
 *
 * With two-factor on, `onSecondFactor` is asked for a code.
 *
 * Throws `WrongPasswordError`, `LoginThrottledError`,
 * `SecondFactorCancelledError`, `SecondFactorExpiredError` or `failed` (the
 * server couldn't be reached, or the email now belongs to another account).
 */
export async function freshLogin(
  trpc: LoginTRPCClient,
  attach: LoginSessionFn,
  account: { email: string; userId: string },
  password: string,
  failed: new () => Error,
  onSecondFactor: SecondFactorPrompt = noSecondFactor,
  secretKey?: SecretKey,
): Promise<void> {
  const session = new HeldSession();
  try {
    try {
      const info = await loginUser(
        trpc,
        session.hold,
        account.email,
        password,
        onSecondFactor,
        secretKey,
      );
      if (info.accountKey) wipe(info.accountKey);
      // The email now belongs to another account: never touch it.
      if (info.userId !== account.userId || !session.isHeld) throw new failed();
    } catch (e) {
      if (e instanceof OpaqueLoginFailedError) throw new WrongPasswordError();
      if (
        e instanceof LoginThrottledError ||
        e instanceof SecondFactorCancelledError ||
        e instanceof SecondFactorExpiredError ||
        e instanceof failed
      )
        throw e;
      throw new failed();
    }
    if (secretsStore.hasServerSession) {
      await endServerSession(trpc);
      // Ended on the server: an attach that throws below must not leave it to be persisted.
      secretsStore.detachServer();
    }
    await session.attach(attach);
  } finally {
    session.release();
  }
}

async function callServer<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (e) {
    if (isThrottled(e)) throw new LoginThrottledError();
    throw new PasswordChangeFailedError();
  }
}
