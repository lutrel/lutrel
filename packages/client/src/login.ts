import { type AuthClient, KE2, OpaqueClient } from "@cloudflare/opaque-ts";
import {
  opaqueConfig as config,
  type DeviceAssertion,
  deriveOpaquePassword,
  deviceLoginChallenge,
  deviceSessionKeyBytes,
  encapsulateDeviceLogin,
  genSalt,
  normalizeEmail,
  OPAQUE_SERVER_IDENTITY,
  type SecretKey,
  unwrapServerAccountKey,
  wipe,
} from "@repo/crypto";
import { opaqueKsf } from "@repo/crypto/services/opaque-ksf";
import {
  finishDeviceLoginOutputSchema,
  finishLoginOutputSchema,
  type LoginSuccess,
  loginSuccessSchema,
  SECOND_FACTOR_EXPIRED,
  SECOND_FACTOR_INVALID,
  type ServerKeyWrap,
  startDeviceLoginOutputSchema,
  startLoginOutputSchema,
  type VaultUnlockInfo,
} from "@repo/schema";
import type { AppRouter } from "@repo/types";
import { fromBase64, toBase64 } from "@repo/util";
import { type TRPCClient, TRPCClientError } from "@trpc/client";
import { b64ToBytes, bytesToB64, opaqueInput, takeBytes } from "./opaque";
import {
  noSecondFactor,
  promptSince,
  SecondFactorCancelledError,
  SecondFactorExpiredError,
  type SecondFactorPrompt,
} from "./second-factor";
import { timed } from "./util/perf";
import {
  isServerAnswer,
  isServerError,
  isThrottled,
  isUnauthorized,
  parseServerResponse,
} from "./util/trpc-errors";

export {
  noSecondFactor,
  SecondFactorCancelledError,
  SecondFactorExpiredError,
  type SecondFactorPrompt,
} from "./second-factor";

export type LoginTRPCClient = Pick<TRPCClient<AppRouter>, "login">;

/** The calls of a password login, so a client of just these can run it. */
export type PasswordLoginTRPCClient = {
  login: Pick<LoginTRPCClient["login"], "startLogin" | "finishLogin" | "verifySecondFactor">;
};

/** `sessionKey`: the login's session key, bytes (`secretsStore.unlockSession` wipes them). */
export type LoginSessionFn = (
  sessionId: string,
  sessionKey: Uint8Array,
  authSalt: Uint8Array<ArrayBuffer>,
) => Promise<void>;

export class LoginStartFailedError extends Error {
  override message = "LoginStartFailedError";
}

export class LoginFinishFailedError extends Error {
  override message = "LoginFinishFailedError";
}

export class OpaqueLoginFailedError extends Error {
  override message = "OpaqueLoginFailedError";
}

/** The server refused the device credential (removed, or the assertion didn't verify). */
export class DeviceLoginRejectedError extends Error {
  override message = "DeviceLoginRejectedError";
}

/** Too many login attempts for this account (or from this IP) — retry later. */
export class LoginThrottledError extends Error {
  override message = "LoginThrottledError";
}

/** The request didn't get through, or the server failed on its side: retry later. */
export class LoginUnreachableError extends Error {
  override message = "LoginUnreachableError";
}

/**
 * The OPAQUE login. When the account has two-factor on, `onSecondFactor` is
 * asked for a code (again after a wrong one) before there is a session; it is
 * never called otherwise.
 *
 * Throws `OpaqueLoginFailedError` (wrong password or unknown email),
 * `LoginThrottledError`, `LoginUnreachableError`, `SecondFactorCancelledError`,
 * `SecondFactorExpiredError`, `LoginStartFailedError` or
 * `LoginFinishFailedError` (the server refused a step; a request that didn't
 * get through or hit a 5xx is `LoginUnreachableError` instead).
 *
 * The caller wipes the `accountKey` it resolves.
 */
export async function loginUser(
  trpc: PasswordLoginTRPCClient,
  loginSession: LoginSessionFn,
  rawEmail: string,
  password: string,
  onSecondFactor: SecondFactorPrompt = noSecondFactor,
  secretKey?: SecretKey,
): Promise<VaultUnlockInfo> {
  const prompt = promptSince(onSecondFactor);
  const opaquePassword = await deriveOpaquePassword(password, rawEmail, secretKey);
  try {
    const login = await loginWithOpaquePassword(
      trpc,
      loginSession,
      rawEmail,
      opaquePassword,
      prompt,
    );
    return { ...login, password };
  } finally {
    wipe(opaquePassword);
  }
}

/** What any login hands out; a device login has no export key, so no account key either (ADR 0007). */
export type AccountLogin = Omit<VaultUnlockInfo, "password" | "accountKey"> &
  Partial<Pick<VaultUnlockInfo, "accountKey">>;

export type PasswordLogin = Omit<VaultUnlockInfo, "password">;

/** `loginUser` with the password already derived (`deriveOpaquePassword`). Same errors. */
export async function loginWithOpaquePassword(
  trpc: PasswordLoginTRPCClient,
  loginSession: LoginSessionFn,
  rawEmail: string,
  opaquePassword: Uint8Array,
  onSecondFactor: SecondFactorPrompt = noSecondFactor,
): Promise<PasswordLogin> {
  const prompt = promptSince(onSecondFactor);
  const email = normalizeEmail(rawEmail);
  const client: AuthClient = new OpaqueClient(config, opaqueKsf);

  const ke1 = await timed("opaque client.authInit", () =>
    client.authInit(opaqueInput(opaquePassword)),
  );
  if (ke1 instanceof Error) throw new OpaqueLoginFailedError();

  const startLoginRequest = bytesToB64(ke1.serialize());

  let loginResponse: string;
  let attemptId: string;
  try {
    ({ loginResponse, attemptId } = parseServerResponse(
      startLoginOutputSchema,
      await timed("opaque startLogin", () =>
        trpc.login.startLogin.mutate({ email, startLoginRequest }),
      ),
    ));
  } catch (err) {
    throw requestFailure(err, LoginStartFailedError);
  }

  let ke2: KE2;
  try {
    ke2 = KE2.deserialize(config, b64ToBytes(loginResponse));
  } catch {
    throw new OpaqueLoginFailedError();
  }

  const finished = await timed("opaque client.authFinish", () =>
    client.authFinish(ke2, OPAQUE_SERVER_IDENTITY, email),
  );
  if (finished instanceof Error) throw new OpaqueLoginFailedError();

  const sessionKey = takeBytes(finished.session_key);
  const exportKey = takeBytes(finished.export_key);
  let accountKey: Uint8Array | null = null;

  try {
    const finishLoginRequest = bytesToB64(finished.ke3.serialize());
    const authSalt = genSalt();
    const login = await finishOpaqueLogin(
      trpc,
      email,
      attemptId,
      finishLoginRequest,
      authSalt,
      prompt,
    );
    accountKey = await openServerWrap(exportKey, login.serverKeyWrap);
    wipe(exportKey);
    // `loginSession` takes the key over.
    await loginSession(login.sessionId, sessionKey, authSalt);
    const { userId, recoveryKeys, vaultKeys, userKeyPair } = login;
    return { email, userId, accountKey, recoveryKeys, vaultKeys, userKeyPair };
  } catch (err) {
    wipe(sessionKey);
    if (accountKey) wipe(accountKey);
    throw err;
  } finally {
    wipe(exportKey);
  }
}

/** The account key from the server's wrap; null when there is none or it doesn't open. */
async function openServerWrap(
  exportKey: Uint8Array,
  wrap: ServerKeyWrap | undefined,
): Promise<Uint8Array | null> {
  if (!wrap) return null;
  try {
    return await unwrapServerAccountKey(exportKey, wrap);
  } catch {
    return null;
  }
}

async function finishOpaqueLogin(
  trpc: PasswordLoginTRPCClient,
  email: string,
  attemptId: string,
  finishLoginRequest: string,
  authSalt: Uint8Array,
  onSecondFactor: SecondFactorPrompt,
): Promise<LoginSuccess> {
  let finishedLogin: Awaited<ReturnType<LoginTRPCClient["login"]["finishLogin"]["mutate"]>>;
  try {
    finishedLogin = parseServerResponse(
      finishLoginOutputSchema,
      await timed("opaque finishLogin", () =>
        trpc.login.finishLogin.mutate({
          email,
          attemptId,
          finishLoginRequest,
          authSalt: toBase64(authSalt),
        }),
      ),
    );
  } catch (err) {
    throw requestFailure(err, LoginFinishFailedError);
  }

  return "secondFactorRequired" in finishedLogin
    ? await passSecondFactor(trpc, finishedLogin.challengeId, onSecondFactor)
    : finishedLogin;
}

/**
 * A device login waiting for its WebAuthn assertion: sign `challenge` with the
 * device credential (`authenticateBiometric`), then `finish`. Single use, and
 * the server drops it after five minutes.
 */
export type PendingDeviceLogin = {
  challenge: Uint8Array;
  startedAt: number;
  finish: (
    assertion: DeviceAssertion,
    loginSession: LoginSessionFn,
    email: string,
    onSecondFactor?: SecondFactorPrompt,
  ) => Promise<AccountLogin>;
  /** Drop a login that won't be finished (wipes its secret); a no-op after `finish`. */
  discard: () => void;
};

/**
 * Start a login with the device credential behind the biometric unlock
 * (`login.startDeviceLogin`). The session key comes from an X-Wing encapsulation
 * to the server's ephemeral key, all of it covered by the signed challenge.
 * Throws like `loginWithOpaquePassword`; a credential or assertion the server refuses is `DeviceLoginRejectedError`.
 */
export async function startDeviceLogin(
  trpc: LoginTRPCClient,
  credentialId: string,
): Promise<PendingDeviceLogin> {
  let started: Awaited<ReturnType<LoginTRPCClient["login"]["startDeviceLogin"]["mutate"]>>;
  try {
    started = parseServerResponse(
      startDeviceLoginOutputSchema,
      await trpc.login.startDeviceLogin.mutate({ credentialId }),
    );
  } catch (err) {
    throw requestFailure(err, DeviceLoginRejectedError);
  }
  const serverPublicKey = fromBase64(started.serverPublicKey);
  const { ciphertext, sharedSecret } = encapsulateTo(serverPublicKey);
  const challenge = deviceLoginChallenge(fromBase64(started.nonce), serverPublicKey, ciphertext);

  let used = false;
  function discard() {
    used = true;
    wipe(sharedSecret);
  }

  async function finish(
    assertion: DeviceAssertion,
    loginSession: LoginSessionFn,
    email: string,
    onSecondFactor: SecondFactorPrompt = noSecondFactor,
  ): Promise<AccountLogin> {
    if (used) throw new DeviceLoginRejectedError();
    const prompt = promptSince(onSecondFactor);
    let sessionKey: Uint8Array;
    try {
      sessionKey = await deviceSessionKeyBytes(sharedSecret, challenge);
    } finally {
      discard();
    }
    const authSalt = genSalt();

    let login: LoginSuccess;
    try {
      login = await finishDevice(assertion, authSalt, prompt);
      await loginSession(login.sessionId, sessionKey, authSalt);
    } catch (err) {
      wipe(sessionKey);
      throw err;
    }
    const { userId, recoveryKeys, vaultKeys, userKeyPair } = login;
    return {
      email: normalizeEmail(email),
      userId,
      recoveryKeys,
      vaultKeys,
      userKeyPair,
    };
  }

  async function finishDevice(
    assertion: DeviceAssertion,
    authSalt: Uint8Array,
    onSecondFactor: SecondFactorPrompt,
  ): Promise<LoginSuccess> {
    let finished: Awaited<ReturnType<LoginTRPCClient["login"]["finishDeviceLogin"]["mutate"]>>;
    try {
      finished = parseServerResponse(
        finishDeviceLoginOutputSchema,
        await trpc.login.finishDeviceLogin.mutate({
          attemptId: started.attemptId,
          clientCiphertext: toBase64(ciphertext),
          ...assertion,
          authSalt: toBase64(authSalt),
        }),
      );
    } catch (err) {
      throw requestFailure(err, DeviceLoginRejectedError);
    }
    return "secondFactorRequired" in finished
      ? await passSecondFactor(trpc, finished.challengeId, onSecondFactor)
      : finished;
  }

  return { challenge, startedAt: Date.now(), finish, discard };
}

/** A public key of the right size that isn't an X-Wing key is a malformed answer of the server. */
function encapsulateTo(serverPublicKey: Uint8Array) {
  try {
    return encapsulateDeviceLogin(serverPublicKey);
  } catch {
    throw new LoginUnreachableError();
  }
}

/** Ask for codes until one is right, the user cancels or the challenge is gone. */
async function passSecondFactor(
  trpc: PasswordLoginTRPCClient,
  challengeId: string,
  onSecondFactor: SecondFactorPrompt,
): Promise<LoginSuccess> {
  let cancelled = false;
  try {
    return await askUntilVerified(trpc, challengeId, onSecondFactor);
  } catch (err) {
    cancelled = err instanceof SecondFactorCancelledError;
    throw err;
  } finally {
    if (!cancelled) onSecondFactor.done?.();
  }
}

async function askUntilVerified(
  trpc: PasswordLoginTRPCClient,
  challengeId: string,
  onSecondFactor: SecondFactorPrompt,
): Promise<LoginSuccess> {
  let invalid = false;
  for (;;) {
    const code = await onSecondFactor({ invalid });
    if (code === null) throw new SecondFactorCancelledError();
    let verified: LoginSuccess | undefined;
    try {
      verified = await verifyCode(trpc, challengeId, code);
    } catch (err) {
      throw onSecondFactor.cancelled?.() ? new SecondFactorCancelledError() : err;
    }
    // The server session of a code verified after the cancel stays unused and dies via its TTL.
    if (onSecondFactor.cancelled?.()) throw new SecondFactorCancelledError();
    if (verified) return verified;
    invalid = true;
  }
}

/** The login, or undefined when the code was wrong. */
async function verifyCode(
  trpc: PasswordLoginTRPCClient,
  challengeId: string,
  code: string,
): Promise<LoginSuccess | undefined> {
  try {
    return parseServerResponse(
      loginSuccessSchema,
      await trpc.login.verifySecondFactor.mutate({ challengeId, code }),
    );
  } catch (err) {
    if (isUnauthorized(err) && err instanceof TRPCClientError) {
      if (err.message === SECOND_FACTOR_INVALID) return undefined;
      if (err.message === SECOND_FACTOR_EXPIRED) throw new SecondFactorExpiredError();
    }
    throw requestFailure(err, LoginFinishFailedError);
  }
}

function requestFailure(err: unknown, Rejected: new () => Error): Error {
  if (isThrottled(err)) return new LoginThrottledError();
  if (!isServerAnswer(err) || isServerError(err)) return new LoginUnreachableError();
  return new Rejected();
}
