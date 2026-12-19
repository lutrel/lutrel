import { genKey, getToken, unwrapServerAccountKey } from "@repo/crypto";
import { db, keysTable, usersTable } from "@repo/db";
import {
  type MemberVault,
  type PushChange,
  RECORD_CRYPTO_VERSION,
  type RecoveryWrapSchema,
  type ServerKeyWrap,
  type UserKeyPair,
  type VaultKeyWrap,
} from "@repo/schema";
import { toBase64 } from "@repo/util";
import { and, eq, isNull } from "drizzle-orm";
import { expect } from "vitest";
import { appRouter } from "../../src/router";
import { createCallerFactory } from "../../src/trpc";
import { replaceKeySet } from "../../src/user/replace-key-set";
import { clientStartLogin, clientStartRegistration } from "../setup/opaque-client";
import { deriveAuthKey, signRequest } from "../setup/signed-request";
import { buildTestContext } from "../setup/test-context";
import { buildRegistrationKeys, buildUserKeys } from "../setup/user-keys";

export const createCaller = createCallerFactory(appRouter);

export async function register(
  email: string,
  password: string,
  invite?: string,
): Promise<{ recoveryKey: Uint8Array; accountKey: Uint8Array }> {
  const caller = createCaller(buildTestContext(undefined));
  const started = await clientStartRegistration(password, email);
  const { registrationResponse } = await caller.register.startRegistration({
    email,
    registrationRequest: started.registrationRequest,
    invite,
  });
  const { registrationRecord, exportKey } = await started.finish(registrationResponse);
  const { recoveryKey, accountKey, userKeys, personalVault, userKeyPair } =
    await buildRegistrationKeys(exportKey);
  await caller.register.finishRegistration({
    email,
    registrationRecord,
    userKeys,
    personalVault,
    userKeyPair,
    invite,
  });
  return { recoveryKey, accountKey };
}

/**
 * An OPAQUE login. For an account with two-factor on, `secondFactorCode` gives
 * the code for the second step (without it, such a login throws).
 */
export async function loginAndGetAuthKey(
  email: string,
  password: string,
  deviceName?: string,
  secondFactorCode?: () => Promise<string>,
): Promise<{
  sessionId: string;
  authKey: Uint8Array;
  vaultKeys: MemberVault[];
  userKeyPair: UserKeyPair;
  serverKeyWrap: ServerKeyWrap | undefined;
  exportKey: Uint8Array;
  recoveryKeys: RecoveryWrapSchema;
}> {
  const caller = createCaller(buildTestContext(undefined));
  const started = await clientStartLogin(password, email);
  const { loginResponse, attemptId } = await caller.login.startLogin({
    email,
    startLoginRequest: started.startLoginRequest,
  });
  const result = await started.finish(loginResponse);
  if (!result) throw new Error("OPAQUE authFinish failed");
  const authSalt = genKey();
  const finishCaller = createCaller(buildTestContext(undefined, deviceName));
  let finished = await finishCaller.login.finishLogin({
    email,
    attemptId,
    finishLoginRequest: result.finishLoginRequest,
    authSalt: toBase64(authSalt),
  });
  if ("secondFactorRequired" in finished) {
    if (!secondFactorCode) throw new Error("second factor required");
    finished = await finishCaller.login.verifySecondFactor({
      challengeId: finished.challengeId,
      code: await secondFactorCode(),
    });
  }
  const authKey = await deriveAuthKey(result.sessionKey, authSalt);
  return {
    sessionId: finished.sessionId,
    authKey,
    vaultKeys: finished.vaultKeys,
    userKeyPair: finished.userKeyPair,
    serverKeyWrap: finished.serverKeyWrap,
    exportKey: result.exportKey,
    recoveryKeys: finished.recoveryKeys,
  };
}

export async function callSigned(
  sessionId: string,
  authKey: Uint8Array,
  type: "mutation" | "query",
  path: string,
  input: Record<string, unknown> | string | undefined,
) {
  const headers = await signRequest({ authKey, sessionId, type, path, input });
  return createCaller(buildTestContext(headers));
}

/** The one key set in the database that is neither closed nor deleted. */
export async function activeKeySet() {
  const [active] = await db
    .select()
    .from(keysTable)
    .where(and(isNull(keysTable.valid_to), isNull(keysTable.deleted_at)));
  if (!active) throw new Error("no active key set");
  return active;
}

/** Log in as a new device would and open the account key with what the server hands out. */
export async function accountKeyViaLogin(email: string, password: string): Promise<Uint8Array> {
  const { exportKey, serverKeyWrap } = await loginAndGetAuthKey(email, password);
  if (!serverKeyWrap) throw new Error("no server key wrap");
  return unwrapServerAccountKey(exportKey, serverKeyWrap);
}

/** Stands in for a change from elsewhere: another key set, under the OPAQUE record as it is. */
export async function replaceActiveKeySet() {
  const active = await activeKeySet();
  const [user] = await db
    .select({ registrationRecord: usersTable.registrationRecord })
    .from(usersTable)
    .where(eq(usersTable.userId, active.userId));
  if (!user) throw new Error("no user");
  const { recoveryKey: _, ...userKeys } = await buildUserKeys(genKey());
  await db.transaction((tx) => replaceKeySet(tx, active, { userKeys, ...user }));
}

/** Turn two-factor on from a fresh session; returns the secret and the backup codes. */
export async function enableTwoFactor(session: { sessionId: string; authKey: Uint8Array }) {
  const { sessionId, authKey } = session;
  const { secret, uri } = await (
    await callSigned(sessionId, authKey, "mutation", "user.startTotpEnrollment", {})
  ).user.startTotpEnrollment({});
  expect(uri).toContain(`secret=${secret}`);
  const input = { code: await getToken(secret) };
  const { backupCodes } = await (
    await callSigned(sessionId, authKey, "mutation", "user.confirmTotp", input)
  ).user.confirmTotp(input);
  return { secret, backupCodes };
}

/** A `record.push` change writing new ciphertext on top of `baseVersion` (0: a new record). */
export function putChange(
  vaultId: string,
  {
    recordId = crypto.randomUUID(),
    baseVersion = 0,
    data = "ENC",
    keyVersion = 1,
  }: { recordId?: string; baseVersion?: number; data?: string; keyVersion?: number } = {},
) {
  return {
    op: "put" as const,
    clientChangeId: crypto.randomUUID(),
    recordId,
    vaultId,
    baseVersion,
    encryptedData: data,
    encryptionNonce: "NONCE",
    cryptoVersion: RECORD_CRYPTO_VERSION,
    keyVersion,
    clientUpdatedAt: new Date().toISOString(),
  } satisfies PushChange;
}

/** A `record.push` change tombstoning the record on top of `baseVersion`, with its sealed content `data`. */
export function deleteChange(
  vaultId: string,
  recordId: string,
  baseVersion: number,
  { data = "TOMB", keyVersion = 1 } = {},
) {
  return {
    op: "delete" as const,
    clientChangeId: crypto.randomUUID(),
    recordId,
    vaultId,
    baseVersion,
    encryptedData: data,
    encryptionNonce: "NONCE",
    cryptoVersion: RECORD_CRYPTO_VERSION,
    keyVersion,
    clientUpdatedAt: new Date().toISOString(),
  } satisfies PushChange;
}

/** The key wrap of a `vault_members` row; a pending invite has none yet. */
export function memberWrap(row: {
  vaultId: string;
  keyVersion: number;
  encryptedVaultKey: string | null;
  vaultKeyEncryptionNonce: string | null;
}): VaultKeyWrap {
  const { vaultId, keyVersion, encryptedVaultKey, vaultKeyEncryptionNonce } = row;
  if (encryptedVaultKey === null || vaultKeyEncryptionNonce === null) {
    throw new Error(`vault ${vaultId}: member has no key wrap`);
  }
  return { vaultId, keyVersion, encryptedVaultKey, vaultKeyEncryptionNonce };
}
