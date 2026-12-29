import { ExpectedAuthResult, KE1, KE3, RegistrationRecord } from "@cloudflare/opaque-ts";
import {
  decapsulateDeviceLogin,
  deviceLoginChallenge,
  deviceSessionKey,
  generateDeviceLoginKeyPair,
  hashEmail,
  hkdf,
  opaqueConfig,
  wipe,
} from "@repo/crypto";
import { db, deviceCredentialsTable, userKeyPairsTable } from "@repo/db";
import {
  emptyInputSchema,
  finishDeviceLoginInputSchema,
  finishDeviceLoginOutputSchema,
  finishLoginInputSchema,
  finishLoginOutputSchema,
  SECOND_FACTOR_EXPIRED,
  SECOND_FACTOR_INVALID,
  SECOND_FACTOR_MAX_ATTEMPTS,
  startDeviceLoginInputSchema,
  startDeviceLoginOutputSchema,
  startLoginInputSchema,
  startLoginOutputSchema,
  verifySecondFactorInputSchema,
  verifySecondFactorOutputSchema,
} from "@repo/schema";
import { fromBase64, fromString, toBase64 } from "@repo/util";
import { TRPCError } from "@trpc/server";
import { and, desc, eq } from "drizzle-orm";
import { loggedProcedure, shortHash } from "../logger";
import { recordAuthFailure, recordLogin, recordRateLimited } from "../metrics";
import { b64ToBytes, bytesToB64, opaqueServer, serverKey } from "../opaque";
import { router } from "../trpc";
import { recordAccountEvent } from "../user/account-events";
import { accountDisabledError, isUserDisabled } from "../user/disabled";
import { webAuthnOrigins } from "../util/allowed-origins";
import { inBackground } from "../util/background";
import {
  claimLoginAttempt,
  countSecondFactorAttempt,
  deleteSession,
  deviceLoginAttempts,
  getLoginLockMs,
  getSecondFactorChallenge,
  isLoginRevoked,
  type LoginThrottle,
  loginAttempts,
  resetLoginThrottle,
  SESSION_MAX_AGE_MS,
  setSecondFactorChallenge,
  setSession,
  takeSecondFactorChallenge,
} from "../util/redis-utils";
import { memberVaults } from "../vault/access";
import { protectedProcedure } from "./auth-middleware";
import { fakeRegistrationRecord } from "./fake-record";
import { checkSecondFactor, hasTotp } from "./two-factor";
import { verifyDeviceProof } from "./webauthn";

type LoginLog = {
  error: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
  info: (obj: object, msg: string) => void;
};

function denyLogin(
  log: LoginLog | undefined,
  stage: string,
  reason: string,
  emailHash: string,
): never {
  log?.warn({ stage, reason, emailHash }, "auth.login.failure");
  recordAuthFailure("login", stage, reason);
  throw new TRPCError({
    code: "UNAUTHORIZED",
    message: "invalid user credentials",
  });
}

function denyDeviceLogin(log: LoginLog | undefined, stage: string, reason: string): never {
  log?.warn({ stage, reason }, "auth.login.failure");
  recordAuthFailure("device_login", stage, reason);
  throw new TRPCError({ code: "UNAUTHORIZED", message: "invalid device credential" });
}

function denySecondFactor(
  log: LoginLog | undefined,
  reason: string,
  message: typeof SECOND_FACTOR_INVALID | typeof SECOND_FACTOR_EXPIRED,
  emailHash?: string,
): never {
  log?.warn({ stage: "verifySecondFactor", reason, emailHash }, "auth.login.failure");
  recordAuthFailure("second_factor", "verifySecondFactor", reason);
  throw new TRPCError({ code: "UNAUTHORIZED", message });
}

function denyThrottled(log: LoginLog | undefined, emailHash: string, lockMs: number): never {
  log?.warn({ emailHash, lockMs }, "auth.login.throttled");
  recordRateLimited("login");
  throw new TRPCError({
    code: "TOO_MANY_REQUESTS",
    message: `too many login attempts, retry in ${Math.ceil(lockMs / 1000)}s`,
  });
}

function optionalBytes(base64: string | undefined): Uint8Array | undefined {
  return base64 === undefined ? undefined : fromBase64(base64);
}

type LoginStage = "finishLogin" | "finishDeviceLogin" | "verifySecondFactor";

const STAGE_FLOW = {
  finishLogin: "login",
  finishDeviceLogin: "device_login",
  verifySecondFactor: "second_factor",
} as const;

/**
 * Refuse a disabled account. Only called once the password or device credential checked out:
 * before that, a disabled account answers like any other.
 */
async function denyIfDisabled(
  log: LoginLog | undefined,
  stage: LoginStage,
  userId: string,
  emailHash: string,
): Promise<void> {
  if (!(await isUserDisabled(userId))) return;
  log?.warn({ stage, reason: "account_disabled", emailHash }, "auth.login.failure");
  recordAuthFailure(STAGE_FLOW[stage], stage, "account_disabled");
  throw accountDisabledError();
}

type KeysFor = Pick<VerifiedLogin, "userId" | "emailHash" | "deviceCredentialId">;

/**
 * What a completed login hands out besides the session: the server's and the
 * recovery wrap of the account key, the wrap of every vault key the user holds
 * and the current keypair. A device login gets no server wrap: it has no export
 * key to open it with (ADR 0007 D3).
 */
async function loginKeys(
  log: LoginLog | undefined,
  stage: LoginStage,
  { userId, emailHash, deviceCredentialId }: KeysFor,
) {
  const keyQueryRes = await db.query.keysTable.findFirst({
    columns: {
      encryptedAccountKey: true,
      accountKeyEncryptionNonce: true,
      recoveryKekSalt: true,
      encryptedAccountKeyRecovery: true,
      accountKeyEncryptionNonceRecovery: true,
    },
    where: {
      userId,
      valid_to: { isNull: true },
      deleted_at: { isNull: true },
    },
  });
  if (!keyQueryRes) denyLogin(log, stage, "no_keys", emailHash);

  // Every vault the user can access, with their wrap of its key.
  const vaultKeys = await memberVaults(userId);

  // The current (highest-version) keypair.
  const [userKeyPair] = await db
    .select({
      keyVersion: userKeyPairsTable.keyVersion,
      publicKey: userKeyPairsTable.publicKey,
      encryptedPrivateKey: userKeyPairsTable.encryptedPrivateKey,
      privateKeyEncryptionNonce: userKeyPairsTable.privateKeyEncryptionNonce,
    })
    .from(userKeyPairsTable)
    .where(eq(userKeyPairsTable.userId, userId))
    .orderBy(desc(userKeyPairsTable.keyVersion))
    .limit(1);
  if (!userKeyPair) denyLogin(log, stage, "no_key_pair", emailHash);

  const {
    recoveryKekSalt,
    encryptedAccountKeyRecovery,
    accountKeyEncryptionNonceRecovery,
    ...serverKeyWrap
  } = keyQueryRes;
  const recoveryKeys = {
    recoveryKekSalt,
    encryptedAccountKeyRecovery,
    accountKeyEncryptionNonceRecovery,
  };

  return {
    ...(!deviceCredentialId && { serverKeyWrap }),
    recoveryKeys,
    vaultKeys,
    userKeyPair,
  };
}

/** The session's auth key (base64), derived from the login's session key as the client does. */
async function sessionAuthKey(sessionKey: string, authSalt: string): Promise<string> {
  const sessionSecret = await hkdf(fromString(sessionKey), "sessionSecret");
  const authKey = await hkdf(sessionSecret, "sessionAuth", fromBase64(authSalt));
  const rawAuthKey = toBase64(authKey);
  wipe(sessionSecret);
  wipe(authKey);
  return rawAuthKey;
}

/** The session key of a device login (base64); refuses a malformed ciphertext. */
async function openSessionKey(
  log: LoginLog | undefined,
  serverPrivateKey: string,
  clientCiphertext: Uint8Array,
  challenge: Uint8Array,
): Promise<string> {
  const privateKey = fromBase64(serverPrivateKey);
  let sharedSecret: Uint8Array;
  try {
    sharedSecret = decapsulateDeviceLogin(privateKey, clientCiphertext);
  } catch {
    denyDeviceLogin(log, "finishDeviceLogin", "key_exchange");
  } finally {
    wipe(privateKey);
  }
  try {
    return await deviceSessionKey(sharedSecret, challenge);
  } finally {
    wipe(sharedSecret);
  }
}

type VerifiedLogin = {
  userId: string;
  emailHash: string;
  rawAuthKey: string;
  deviceName?: string;
  startedAt: number;
  // Set for a device login (`passwordless` session).
  deviceCredentialId?: string;
};

/**
 * The end of a verified login (password or device credential): with
 * two-factor on, a challenge for `verifySecondFactor` instead of a session.
 * Only said after the first factor passed, so it reveals nothing about an
 * account to someone who can't log in to it. A device login leaves the
 * password throttle alone: it proves nothing about password guesses.
 */
async function completeLogin(log: LoginLog | undefined, stage: LoginStage, login: VerifiedLogin) {
  const { userId, emailHash, rawAuthKey, deviceName, deviceCredentialId } = login;
  await denyIfDisabled(log, stage, userId, emailHash);
  if (await hasTotp(userId)) {
    const challengeId = await setSecondFactorChallenge(login);
    log?.info({ emailHash }, "auth.login.second_factor_required");
    return { secondFactorRequired: true as const, challengeId };
  }

  const keys = await loginKeys(log, stage, login);
  const sessionId = await openSession(log, stage, login, {
    userId,
    rawAuthKey,
    authenticatedAt: Date.now(),
    deviceName,
    ...(deviceCredentialId && { deviceCredentialId, passwordless: true }),
  });
  // Only after openSession: a login refused as revoked must not reset the throttle.
  if (!deviceCredentialId) await resetLoginThrottle(emailHash);

  log?.info({ emailHash, device: deviceCredentialId !== undefined }, "auth.login.success");
  recordLogin(deviceCredentialId ? "device" : "password", false);
  await recordAccountEvent(userId, deviceCredentialId ? "device_login" : "login", {
    deviceName,
    log,
  });
  return { sessionId, userId, ...keys };
}

type NewSession = Parameters<typeof setSession>[0];

function denyRevoked(log: LoginLog | undefined, stage: LoginStage, emailHash: string): never {
  if (stage === "finishLogin") denyLogin(log, stage, "revoked", emailHash);
  if (stage === "finishDeviceLogin") denyDeviceLogin(log, stage, "revoked");
  denySecondFactor(log, "revoked", SECOND_FACTOR_EXPIRED, emailHash);
}

/**
 * Store the login's session, then check `isLoginRevoked` again: a password change whose
 * cut-off landed after the first check missed this session, so it ends here (auth.md, Login).
 */
async function openSession(
  log: LoginLog | undefined,
  stage: LoginStage,
  { emailHash, startedAt }: Pick<VerifiedLogin, "emailHash" | "startedAt">,
  session: NewSession,
): Promise<string> {
  const sessionId = await setSession(session, (err) =>
    log?.warn({ err }, "auth.session_evict_failed"),
  );
  if (await isLoginRevoked(session.userId, startedAt)) {
    await deleteSession(sessionId, session.userId);
    denyRevoked(log, stage, emailHash);
  }
  return sessionId;
}

/** The client's KE1 and the record to answer it with: the user's, or the fake one for an unknown email. */
function decodeLoginStart(
  log: LoginLog | undefined,
  emailHash: string,
  start: { startLoginRequest: string; storedRecord?: string; fakeRecord?: RegistrationRecord },
): { ke1: KE1; record: RegistrationRecord } {
  try {
    const ke1 = KE1.deserialize(opaqueConfig, b64ToBytes(start.startLoginRequest));
    const record =
      start.storedRecord !== undefined
        ? RegistrationRecord.deserialize(opaqueConfig, b64ToBytes(start.storedRecord))
        : start.fakeRecord;
    if (!record) throw new Error("no fake record");
    return { ke1, record };
  } catch {
    denyLogin(log, "startLogin", "decode_failed", emailHash);
  }
}

type SecondFactorChallenge = NonNullable<Awaited<ReturnType<typeof getSecondFactorChallenge>>>;

/** Refuses a locked email and a challenge past its attempts; resolves the attempts counted. */
async function admitSecondFactor(
  log: LoginLog | undefined,
  challengeId: string,
  emailHash: string,
  throttle: LoginThrottle,
): Promise<number> {
  const lockedMs = await getLoginLockMs(emailHash, throttle);
  if (lockedMs > 0) denyThrottled(log, emailHash, lockedMs);

  const attempts = await countSecondFactorAttempt(challengeId);
  if (attempts < 0 || attempts > SECOND_FACTOR_MAX_ATTEMPTS) {
    await takeSecondFactorChallenge(challengeId);
    denySecondFactor(log, "attempts_exhausted", SECOND_FACTOR_EXPIRED, emailHash);
  }
  return attempts;
}

/** Spends the code; a wrong one is refused, and the last allowed one ends the challenge. */
async function spendSecondFactorCode(
  log: LoginLog | undefined,
  challenge: SecondFactorChallenge & { challengeId: string; throttle: LoginThrottle },
  code: string,
  attempts: number,
): Promise<void> {
  const { challengeId, userId, emailHash, throttle } = challenge;
  const lockMs = await claimLoginAttempt(emailHash, throttle);
  if (lockMs > 0) denyThrottled(log, emailHash, lockMs);
  if (await checkSecondFactor(userId, code)) return;

  inBackground(
    recordAccountEvent(userId, "second_factor_failed", {
      deviceName: challenge.deviceName,
      log,
    }),
  );
  if (attempts >= SECOND_FACTOR_MAX_ATTEMPTS) {
    await takeSecondFactorChallenge(challengeId);
    denySecondFactor(log, "wrong_code", SECOND_FACTOR_EXPIRED, emailHash);
  }
  denySecondFactor(log, "wrong_code", SECOND_FACTOR_INVALID, emailHash);
}

/** The session of a login that passed its second factor. */
async function secondFactorSession(
  log: LoginLog | undefined,
  challenge: SecondFactorChallenge,
  throttle: LoginThrottle,
): Promise<string> {
  const { userId, emailHash, deviceCredentialId } = challenge;
  const sessionId = await openSession(log, "verifySecondFactor", challenge, {
    userId,
    rawAuthKey: challenge.rawAuthKey,
    authenticatedAt: Date.now(),
    deviceName: challenge.deviceName,
    secondFactor: true,
    ...(deviceCredentialId && { deviceCredentialId, passwordless: true }),
  });
  await resetLoginThrottle(emailHash, throttle);

  log?.info({ emailHash }, "auth.login.success");
  recordLogin(deviceCredentialId ? "device" : "password", true);
  await recordAccountEvent(userId, deviceCredentialId ? "device_login" : "login", {
    deviceName: challenge.deviceName,
    log,
  });
  return sessionId;
}

export const loginRouter = router({
  startLogin: loggedProcedure
    .input(startLoginInputSchema)
    .output(startLoginOutputSchema)
    .mutation(async ({ input, ctx }) => {
      const log = ctx.req?.log;
      const { startLoginRequest, email } = input;
      const emailHash = toBase64(await hashEmail(serverKey, email));

      const lockMs = await claimLoginAttempt(emailHash);
      if (lockMs > 0) denyThrottled(log, emailHash, lockMs);

      // Before the read: a password change committed after it still revokes.
      const startedAt = Date.now();
      const [res, fakeRecord] = await Promise.all([
        db.query.usersTable.findFirst({
          columns: { registrationRecord: true, userId: true },
          where: { emailHash, deleted_at: { isNull: true } },
        }),
        fakeRegistrationRecord(email).catch(() => undefined),
      ]);

      const { ke1, record } = decodeLoginStart(log, emailHash, {
        startLoginRequest,
        storedRecord: res?.registrationRecord,
        fakeRecord,
      });

      if (!res) log?.warn({ stage: "startLogin", emailHash }, "auth.login.unknown_user");

      // credential_identifier = email. client_identity = email is mixed into MAC
      // transcripts — must match what the client passes to authFinish.
      const initResult = await opaqueServer.authInit(ke1, record, email, email);
      if (initResult instanceof Error) {
        denyLogin(log, "startLogin", "opaque_start_failed", emailHash);
      }

      const loginResponse = bytesToB64(initResult.ke2.serialize());
      const expected = bytesToB64(initResult.expected.serialize());

      const attemptId = await loginAttempts.set({
        userId: res?.userId ?? null,
        emailHash,
        expected,
        startedAt,
      });

      return { loginResponse, attemptId };
    }),

  finishLogin: loggedProcedure
    .input(finishLoginInputSchema)
    .output(finishLoginOutputSchema)
    .mutation(async ({ input, ctx }) => {
      const log = ctx.req?.log;
      const { finishLoginRequest, email, authSalt, attemptId } = input;
      const emailHash = toBase64(await hashEmail(serverKey, email));

      const loginAttempt = await loginAttempts.take(attemptId);
      if (!loginAttempt || loginAttempt.emailHash !== emailHash) {
        denyLogin(log, "finishLogin", "no_login_attempt", emailHash);
      }
      const { userId } = loginAttempt;
      if (!userId) denyLogin(log, "finishLogin", "user_not_found", emailHash);

      let ke3: KE3;
      let expected: ExpectedAuthResult;
      try {
        ke3 = KE3.deserialize(opaqueConfig, b64ToBytes(finishLoginRequest));
        expected = ExpectedAuthResult.deserialize(opaqueConfig, b64ToBytes(loginAttempt.expected));
      } catch {
        denyLogin(log, "finishLogin", "decode_failed", emailHash);
      }

      const finResult = opaqueServer.authFinish(ke3, expected);
      if (finResult instanceof Error) {
        // Not awaited: a slower answer than for an unknown email would reveal the account.
        inBackground(
          recordAccountEvent(userId, "login_failed", { deviceName: ctx.deviceName, log }),
        );
        denyLogin(log, "finishLogin", "opaque_finish_failed", emailHash);
      }

      // The account may have been deleted between startLogin and finishLogin.
      const userQueryRes = await db.query.usersTable.findFirst({
        columns: { userId: true },
        where: { userId, deleted_at: { isNull: true } },
      });
      if (!userQueryRes) denyLogin(log, "finishLogin", "user_not_found", emailHash);
      // Password changed or recovered since startLogin: the old one doesn't log in.
      if (await isLoginRevoked(userId, loginAttempt.startedAt)) {
        denyRevoked(log, "finishLogin", emailHash);
      }

      const rawAuthKey = await sessionAuthKey(bytesToB64(finResult.session_key), authSalt);
      return await completeLogin(log, "finishLogin", {
        userId,
        emailHash,
        rawAuthKey,
        deviceName: ctx.deviceName,
        startedAt: loginAttempt.startedAt,
      });
    }),

  // The WebAuthn challenge (or the desktop key's signed one) covers the nonce, our public key and the
  // client's ciphertext, so the proof vouches for the session key; see docs/architecture/auth.md (device login).
  startDeviceLogin: loggedProcedure
    .input(startDeviceLoginInputSchema)
    .output(startDeviceLoginOutputSchema)
    .mutation(async ({ input, ctx }) => {
      const log = ctx.req?.log;
      const startedAt = Date.now();
      const credential = await db.query.deviceCredentialsTable.findFirst({
        columns: { userId: true },
        where: { credentialId: input.credentialId },
      });
      if (!credential) denyDeviceLogin(log, "startDeviceLogin", "unknown_credential");

      const nonce = crypto.getRandomValues(new Uint8Array(32));
      const { privateKey, publicKey } = generateDeviceLoginKeyPair();
      const attemptId = await deviceLoginAttempts.set({
        userId: credential.userId,
        credentialId: input.credentialId,
        nonce: toBase64(nonce),
        serverPrivateKey: toBase64(privateKey),
        serverPublicKey: toBase64(publicKey),
        startedAt,
      });
      wipe(privateKey);
      return { attemptId, nonce: toBase64(nonce), serverPublicKey: toBase64(publicKey) };
    }),

  finishDeviceLogin: loggedProcedure
    .input(finishDeviceLoginInputSchema)
    .output(finishDeviceLoginOutputSchema)
    .mutation(async ({ input, ctx }) => {
      const log = ctx.req?.log;
      const attempt = await deviceLoginAttempts.take(input.attemptId);
      if (!attempt) denyDeviceLogin(log, "finishDeviceLogin", "no_login_attempt");
      const { userId, credentialId } = attempt;

      const [credential, user] = await Promise.all([
        db.query.deviceCredentialsTable.findFirst({
          where: { credentialId, userId },
        }),
        db.query.usersTable.findFirst({
          columns: { emailHash: true },
          where: { userId, deleted_at: { isNull: true } },
        }),
      ]);
      if (!credential || !user) denyDeviceLogin(log, "finishDeviceLogin", "credential_gone");
      // Like a session's hard cap: the password has to come back now and then.
      if (Date.now() - credential.passwordVerifiedAt.getTime() > SESSION_MAX_AGE_MS)
        denyDeviceLogin(log, "finishDeviceLogin", "password_too_old");

      const clientCiphertext = fromBase64(input.clientCiphertext);
      const challenge = deviceLoginChallenge(
        fromBase64(attempt.nonce),
        fromBase64(attempt.serverPublicKey),
        clientCiphertext,
      );
      const verified = verifyDeviceProof(
        {
          authenticatorData: optionalBytes(input.authenticatorData),
          clientDataJSON: optionalBytes(input.clientDataJSON),
          signature: fromBase64(input.signature),
        },
        {
          publicKey: fromBase64(credential.publicKey),
          algorithm: credential.algorithm,
          signCount: credential.signCount,
        },
        { challenge, origins: webAuthnOrigins },
      );
      if (!verified.ok) denyDeviceLogin(log, "finishDeviceLogin", verified.reason);
      if (await isLoginRevoked(userId, attempt.startedAt))
        denyRevoked(log, "finishDeviceLogin", user.emailHash);

      // Compare-and-swap: of two logins with one counter value one wins, and a
      // credential deleted meanwhile (revoked) matches nothing. A counter-less
      // authenticator (always 0) never conflicts with itself.
      const [counted] = await db
        .update(deviceCredentialsTable)
        .set({ signCount: verified.signCount, lastUsedAt: new Date() })
        .where(
          and(
            eq(deviceCredentialsTable.credentialId, credentialId),
            eq(deviceCredentialsTable.signCount, credential.signCount),
          ),
        )
        .returning({ credentialId: deviceCredentialsTable.credentialId });
      if (!counted) denyDeviceLogin(log, "finishDeviceLogin", "sign_count");

      const sessionKey = await openSessionKey(
        log,
        attempt.serverPrivateKey,
        clientCiphertext,
        challenge,
      );
      return await completeLogin(log, "finishDeviceLogin", {
        userId,
        emailHash: user.emailHash,
        rawAuthKey: await sessionAuthKey(sessionKey, input.authSalt),
        deviceName: ctx.deviceName,
        startedAt: attempt.startedAt,
        deviceCredentialId: credentialId,
      });
    }),

  // Each code claims a throttle attempt right before it is checked, so parallel guesses can't pass
  // the lock; see docs/architecture/auth.md (login, second factor).
  verifySecondFactor: loggedProcedure
    .input(verifySecondFactorInputSchema)
    .output(verifySecondFactorOutputSchema)
    .mutation(async ({ input, ctx }) => {
      const log = ctx.req?.log;
      const { challengeId, code } = input;

      const challenge = await getSecondFactorChallenge(challengeId);
      if (!challenge) denySecondFactor(log, "no_challenge", SECOND_FACTOR_EXPIRED);
      const { userId, emailHash } = challenge;
      const throttle = challenge.deviceCredentialId ? "device" : "password";
      const attempts = await admitSecondFactor(log, challengeId, emailHash, throttle);

      // Password changed or recovered since the login started: the challenge is
      // dead. Checked (and the keys loaded) before the code is spent, so a
      // failure here doesn't burn a backup code or TOTP step.
      if (await isLoginRevoked(userId, challenge.startedAt)) {
        await takeSecondFactorChallenge(challengeId);
        denyRevoked(log, "verifySecondFactor", emailHash);
      }
      await denyIfDisabled(log, "verifySecondFactor", userId, emailHash);
      const keys = await loginKeys(log, "verifySecondFactor", challenge);

      await spendSecondFactorCode(log, { ...challenge, challengeId, throttle }, code, attempts);
      // Single use: a parallel request with another good code gets nothing.
      if (!(await takeSecondFactorChallenge(challengeId))) {
        denySecondFactor(log, "challenge_taken", SECOND_FACTOR_EXPIRED, emailHash);
      }

      const sessionId = await secondFactorSession(log, challenge, throttle);
      return { sessionId, userId, ...keys };
    }),

  logout: protectedProcedure.input(emptyInputSchema).mutation(async ({ ctx }) => {
    await deleteSession(ctx.sessionId, ctx.userId);
    ctx.req?.log?.info({ sidHash: await shortHash(ctx.sessionId) }, "auth.logout");
    return { ok: true } as const;
  }),
});
