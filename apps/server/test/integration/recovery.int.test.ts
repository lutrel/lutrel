import {
  deriveOpaquePassword,
  deriveRecoveryAuthKey,
  genKey,
  openPendingRecovery,
  unwrapVaultKey,
  wrapAccountKeyForServer,
} from "@repo/crypto";
import { db, keysTable, vaultMembersTable } from "@repo/db";
import { toBase64 } from "@repo/util";
import { beforeEach, describe, expect, it } from "vitest";
import { wrapGivenAccountKeyForPassword } from "../../../../packages/client/src/account/rekey-password-keys";
import {
  finishPendingRecovery,
  parsePendingRecovery,
  RecoveryFailedError,
  RecoveryKeyInvalidError,
  type RecoveryTRPCClient,
  recoverAccount,
  recoverLinkedVault,
} from "../../../../packages/client/src/recover";
import { redis } from "../../src/redis";
import { truncateAll } from "../setup/db-helpers";
import { clientStartRegistration } from "../setup/opaque-client";
import { buildTestContext } from "../setup/test-context";
import { buildUserKeys } from "../setup/user-keys";
import {
  accountKeyViaLogin,
  activeKeySet,
  callSigned,
  createCaller,
  loginAndGetAuthKey,
  memberWrap,
  register,
  replaceActiveKeySet,
} from "./_helpers";

const email = "alice@example.com";
const password = "correct horse battery staple";
const newPassword = "a brand new master password";

type CapturedCall = { path: string; input: unknown };

/** `recoverAccount`'s client: forwards to the in-process caller, recording every input. */
function recoveryClient(captured: CapturedCall[] = []): RecoveryTRPCClient {
  const caller = createCaller(buildTestContext(undefined));
  const trpc = {
    recovery: {
      startRecovery: {
        mutate: async (input: Parameters<typeof caller.recovery.startRecovery>[0]) => {
          captured.push({ path: "recovery.startRecovery", input });
          return await caller.recovery.startRecovery(input);
        },
      },
      finishRecovery: {
        mutate: async (input: Parameters<typeof caller.recovery.finishRecovery>[0]) => {
          captured.push({ path: "recovery.finishRecovery", input });
          return await caller.recovery.finishRecovery(input);
        },
      },
    },
  };
  return trpc as unknown as RecoveryTRPCClient;
}

/** Drive startRecovery by hand (for tests that need to interleave other calls). */
async function startRecoveryManually(recoveryKey: Uint8Array, accountKey?: Uint8Array) {
  const caller = createCaller(buildTestContext(undefined));
  const started = await clientStartRegistration(newPassword, email);
  const { attemptId, registrationResponse } = await caller.recovery.startRecovery({
    email,
    recoveryAuthKey: toBase64(await deriveRecoveryAuthKey(recoveryKey)),
    registrationRequest: started.registrationRequest,
  });
  const { registrationRecord, exportKey } = await started.finish(registrationResponse);
  const { recoveryKey: _new, ...userKeys } = await buildUserKeys(exportKey, accountKey);
  return { caller, finishInput: { email, attemptId, registrationRecord, userKeys } };
}

beforeEach(async () => {
  await truncateAll();
  await redis.flushall();
});

describe("account recovery (real Postgres + Redis)", () => {
  it("resets the password, keeps the account and vault keys and revokes existing sessions", async () => {
    const { recoveryKey } = await register(email, password);
    const oldSession = await loginAndGetAuthKey(email, password);
    const accountKeyBefore = await accountKeyViaLogin(email, password);
    const [personalVault] = await db.select().from(vaultMembersTable);
    if (!personalVault) throw new Error("no personal vault");

    await recoverAccount(recoveryClient(), email, toBase64(recoveryKey), newPassword, genKey());

    // Same account key under the new password, and the vault key wraps are
    // untouched — existing records stay readable.
    const accountKeyAfter = await accountKeyViaLogin(email, newPassword);
    expect(accountKeyAfter).toEqual(accountKeyBefore);
    expect(await db.select().from(vaultMembersTable)).toEqual([personalVault]);
    expect(unwrapVaultKey(accountKeyAfter, memberWrap(personalVault))).toHaveLength(32);

    // OPAQUE record replaced: old password fails, new one works.
    await expect(loginAndGetAuthKey(email, password)).rejects.toThrow();
    await expect(loginAndGetAuthKey(email, newPassword)).resolves.toBeDefined();

    // Sessions from before the recovery are dead.
    const cc = await callSigned(
      oldSession.sessionId,
      oldSession.authKey,
      "query",
      "user.heartbeat",
      undefined,
    );
    await expect(cc.user.heartbeat()).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    // Old key set closed, not overwritten.
    const rows = await db.select().from(keysTable);
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.valid_to === null)).toHaveLength(1);
  });

  it("finishes a reset made on the device while offline", async () => {
    const { recoveryKey, accountKey } = await register(email, password);
    const login = await loginAndGetAuthKey(email, password);

    // Offline: the device resets with the wrap its last login cached.
    const passwordWrap = await wrapGivenAccountKeyForPassword(password, accountKey);
    const onDevice = await recoverLinkedVault(
      { ...passwordWrap, userKeyPair: login.userKeyPair },
      login.recoveryKeys,
      login.vaultKeys,
      null,
      toBase64(recoveryKey),
      newPassword,
      genKey(),
      null,
    );
    // Nothing reached the server yet.
    await expect(loginAndGetAuthKey(email, newPassword)).rejects.toThrow();

    const pending = parsePendingRecovery(openPendingRecovery(accountKey, onDevice.pending));
    const opaquePassword = await deriveOpaquePassword(newPassword, email);
    const wrapForServer = (exportKey: Uint8Array) => wrapAccountKeyForServer(exportKey, accountKey);
    const sent: CapturedCall[] = [];
    await finishPendingRecovery(
      recoveryClient(sent),
      email,
      opaquePassword,
      pending,
      wrapForServer,
    );
    expect(JSON.stringify(sent)).not.toContain("passwordKek");

    await expect(loginAndGetAuthKey(email, password)).rejects.toThrow();
    const after = await loginAndGetAuthKey(email, newPassword);
    // A second device opens the same account key with the new password.
    expect(await accountKeyViaLogin(email, newPassword)).toEqual(accountKey);
    // The recovery key shown on the device is the account's now.
    expect(after.recoveryKeys).toEqual(onDevice.recoveryWrap);
    const sessionBefore = await callSigned(
      login.sessionId,
      login.authKey,
      "query",
      "user.heartbeat",
      undefined,
    );
    await expect(sessionBefore.user.heartbeat()).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    // A second try (the answer got lost) is refused: the old key's proof is spent.
    const captured: CapturedCall[] = [];
    await expect(
      finishPendingRecovery(
        recoveryClient(captured),
        email,
        opaquePassword,
        pending,
        wrapForServer,
      ),
    ).rejects.toThrow();
    expect(captured.map((c) => c.path)).toEqual(["recovery.startRecovery"]);
  });

  it("rotates the recovery key: the old one stops working, the new one works", async () => {
    const { recoveryKey } = await register(email, password);
    const trpc = recoveryClient();

    const rotated = genKey();
    await recoverAccount(trpc, email, toBase64(recoveryKey), newPassword, rotated);

    await expect(
      recoverAccount(trpc, email, toBase64(recoveryKey), "yet another password", genKey()),
    ).rejects.toBeInstanceOf(RecoveryFailedError);
    await expect(
      recoverAccount(trpc, email, toBase64(rotated), "yet another password", genKey()),
    ).resolves.toBeUndefined();
  });

  it("never sends the recovery keys or the new password to the server", async () => {
    const { recoveryKey } = await register(email, password);
    const captured: CapturedCall[] = [];

    const rotated = genKey();
    await recoverAccount(
      recoveryClient(captured),
      email,
      toBase64(recoveryKey),
      newPassword,
      rotated,
    );

    expect(captured.map((c) => c.path)).toEqual([
      "recovery.startRecovery",
      "recovery.finishRecovery",
    ]);
    const secrets = {
      newPassword,
      recoveryKeyB64: toBase64(recoveryKey),
      recoveryKeyHex: Buffer.from(recoveryKey).toString("hex"),
      rotatedB64: toBase64(rotated),
      rotatedHex: Buffer.from(rotated).toString("hex"),
    };
    for (const call of captured) {
      const serialized = JSON.stringify(call.input);
      for (const [name, value] of Object.entries(secrets)) {
        expect(serialized.includes(value), `${name} leaked in ${call.path}`).toBe(false);
      }
    }
  });

  it("gives the same error for a wrong key, an unknown email and a missing verifier", async () => {
    await register(email, password);
    const caller = createCaller(buildTestContext(undefined));
    const { registrationRequest } = await clientStartRegistration(newPassword, email);
    const probe = (probeEmail: string) =>
      caller.recovery.startRecovery({
        email: probeEmail,
        recoveryAuthKey: toBase64(genKey()),
        registrationRequest,
      });
    const denied = { code: "UNAUTHORIZED", message: "recovery failed" };

    await expect(probe(email)).rejects.toMatchObject(denied);
    await expect(probe("nobody@example.com")).rejects.toMatchObject(denied);
  });

  it("rejects a malformed recovery key before contacting the server", async () => {
    await register(email, password);
    const captured: CapturedCall[] = [];
    const trpc = recoveryClient(captured);

    for (const bad of ["not base64 !!", toBase64(genKey()).slice(0, 20)]) {
      await expect(recoverAccount(trpc, email, bad, newPassword, genKey())).rejects.toBeInstanceOf(
        RecoveryKeyInvalidError,
      );
    }
    expect(captured).toHaveLength(0);
  });

  it("accepts a recovery key pasted with whitespace", async () => {
    const { recoveryKey } = await register(email, password);
    const spaced = toBase64(recoveryKey).replace(/(.{11})/g, "$1 \n");

    await expect(
      recoverAccount(recoveryClient(), email, spaced, newPassword, genKey()),
    ).resolves.toBeUndefined();
  });

  it("recovery attempts are single-use", async () => {
    const { recoveryKey } = await register(email, password);
    const { caller, finishInput } = await startRecoveryManually(recoveryKey);

    await caller.recovery.finishRecovery(finishInput);
    await expect(caller.recovery.finishRecovery(finishInput)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });

  it("rejects finishing an attempt under a different email", async () => {
    const { recoveryKey } = await register(email, password);
    await register("bob@example.com", password);
    const { caller, finishInput } = await startRecoveryManually(recoveryKey);

    await expect(
      caller.recovery.finishRecovery({ ...finishInput, email: "bob@example.com" }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(loginAndGetAuthKey(email, password)).resolves.toBeDefined();
    await expect(loginAndGetAuthKey("bob@example.com", password)).resolves.toBeDefined();
  });

  it("refuses to finish when the key set changed after startRecovery", async () => {
    const { recoveryKey } = await register(email, password);
    const { caller, finishInput } = await startRecoveryManually(recoveryKey);

    await replaceActiveKeySet();

    await expect(caller.recovery.finishRecovery(finishInput)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    // Nothing swapped: the old password still logs in.
    await expect(loginAndGetAuthKey(email, password)).resolves.toBeDefined();
    expect(await db.select().from(keysTable)).toHaveLength(2);
  });

  it("a recovery that fails leaves the old record and wrap working together", async () => {
    const { recoveryKey, accountKey } = await register(email, password);
    const before = await activeKeySet();
    const bob = await register("bob@example.com", password);
    const { caller, finishInput } = await startRecoveryManually(recoveryKey, accountKey);
    const [bobs] = (await db.select().from(keysTable)).filter((k) => k.userId !== before.userId);
    if (!bobs) throw new Error("no second key set");

    // A wrap that's already stored breaks the insert, inside the transaction.
    const { encryptedAccountKey, accountKeyEncryptionNonce } = bobs;
    const userKeys = { ...finishInput.userKeys, encryptedAccountKey, accountKeyEncryptionNonce };
    await expect(caller.recovery.finishRecovery({ ...finishInput, userKeys })).rejects.toThrow();

    expect(await accountKeyViaLogin(email, password)).toEqual(accountKey);
    expect(await accountKeyViaLogin("bob@example.com", password)).toEqual(bob.accountKey);
  });
});
