import {
  deriveRecoveryAuthKey,
  generateSecretKey,
  SESSION_SIGNED_OUT,
  unwrapAccountKeyWithRecoveryKey,
  unwrapVaultKey,
  wrapAccountKeyForServer,
} from "@repo/crypto";
import { db, deviceCredentialsTable, keysTable, usersTable, vaultMembersTable } from "@repo/db";
import { toBase64 } from "@repo/util";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  changeAccountPassword,
  changeAccountSecretKey,
  PasswordChangeFailedError,
  type PasswordChangeTRPCClient,
  WrongPasswordError,
} from "../../../../packages/client/src/account/change-password";
import { wrapGivenAccountKeyForPassword } from "../../../../packages/client/src/account/rekey-password-keys";
import type { LoginSessionFn } from "../../../../packages/client/src/login";
import { unwrapAccountKeyWithPassword } from "../../../../packages/client/src/util/derive-password-kek";
import { secretsStore } from "../../../../packages/store/src/secrets-store";
import { FRESH_AUTH_WINDOW_MS } from "../../src/auth/auth-middleware";
import { redis } from "../../src/redis";
import { purgeClosedKeySets } from "../../src/user/purge-key-sets";
import { DAY_MS } from "../../src/util/time";
import { truncateAll } from "../setup/db-helpers";
import { fakeAuthenticator } from "../setup/fake-authenticator";
import { clientStartRegistration } from "../setup/opaque-client";
import { deriveAuthKey } from "../setup/signed-request";
import { buildTestContext } from "../setup/test-context";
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

/** `changeAccountPassword`'s client: public login, `user.*` signed with `attach`'s session. */
function passwordChangeClient(captured: CapturedCall[] = []) {
  const caller = createCaller(buildTestContext(undefined));
  let session: { sessionId: string; authKey: Uint8Array } | undefined;

  const attach: LoginSessionFn = async (sessionId, sessionKey, authSalt) => {
    session = { sessionId, authKey: await deriveAuthKey(sessionKey, authSalt) };
  };

  function signed<P extends "startPasswordChange" | "finishPasswordChange">(procedure: P) {
    return {
      mutate: async (input: Record<string, unknown>) => {
        const path = `user.${procedure}`;
        captured.push({ path, input });
        if (!session) throw new Error("no session attached");
        const signedCaller = await callSigned(
          session.sessionId,
          session.authKey,
          "mutation",
          path,
          input,
        );
        const forward = signedCaller.user[procedure] as (input: unknown) => Promise<unknown>;
        return await forward(input);
      },
    };
  }

  const trpc = {
    login: {
      startLogin: {
        mutate: async (input: Parameters<typeof caller.login.startLogin>[0]) => {
          captured.push({ path: "login.startLogin", input });
          return await caller.login.startLogin(input);
        },
      },
      finishLogin: {
        mutate: async (input: Parameters<typeof caller.login.finishLogin>[0]) => {
          captured.push({ path: "login.finishLogin", input });
          return await caller.login.finishLogin(input);
        },
      },
    },
    user: {
      startPasswordChange: signed("startPasswordChange"),
      finishPasswordChange: signed("finishPasswordChange"),
    },
  };
  return {
    trpc: trpc as unknown as PasswordChangeTRPCClient,
    attach,
    session: () => session,
  };
}

/** Register Alice and unlock her account key in memory, as an unlocked vault would. */
async function registerAndUnlock() {
  const { accountKey, recoveryKey } = await register(email, password);
  secretsStore.unlockWithAccountKey(accountKey.slice());
  const [user] = await db.select({ userId: usersTable.userId }).from(usersTable);
  if (!user) throw new Error("no user");
  const { userKeyPair } = await loginAndGetAuthKey(email, password);
  const passwordWrap = await wrapGivenAccountKeyForPassword(password, accountKey);
  const material = { ...passwordWrap, userKeyPair };
  return { accountKey, recoveryKey, account: { email, userId: user.userId }, material };
}

beforeEach(async () => {
  await truncateAll();
  await redis.flushall();
});

afterEach(() => secretsStore.lock());

describe("password change (real Postgres + Redis)", () => {
  it("rewraps the same account key, swaps the OPAQUE record and revokes every session", async () => {
    const { accountKey, account, material } = await registerAndUnlock();
    const oldSession = await loginAndGetAuthKey(email, password);
    const authenticator = fakeAuthenticator();
    const credential = {
      credentialId: authenticator.credentialId,
      publicKey: authenticator.publicKey,
      algorithm: authenticator.algorithm,
    };
    await (
      await callSigned(
        oldSession.sessionId,
        oldSession.authKey,
        "mutation",
        "user.registerDeviceCredential",
        credential,
      )
    ).user.registerDeviceCredential(credential);
    const before = await activeKeySet();
    const [personalVault] = await db.select().from(vaultMembersTable);
    if (!personalVault) throw new Error("no personal vault");
    const { trpc, attach, session } = passwordChangeClient();

    const changed = await changeAccountPassword(
      trpc,
      attach,
      account,
      material,
      password,
      newPassword,
    );

    // The device's new wrap and the server's open the same account key.
    const after = await activeKeySet();
    expect(await unwrapAccountKeyWithPassword(newPassword, changed)).toEqual(accountKey);
    expect(after.encryptedAccountKey).not.toBe(changed.encryptedAccountKey);
    expect(changed.userKeyPair).toEqual(material.userKeyPair);
    expect(await accountKeyViaLogin(email, newPassword)).toEqual(accountKey);
    // Recovery wrap and vault keys untouched: the recovery key and records still work.
    expect(after).toMatchObject({
      recoveryKekSalt: before.recoveryKekSalt,
      encryptedAccountKeyRecovery: before.encryptedAccountKeyRecovery,
      recoveryVerifier: before.recoveryVerifier,
    });
    expect(await db.select().from(vaultMembersTable)).toEqual([personalVault]);
    expect(unwrapVaultKey(accountKey, memberWrap(personalVault))).toHaveLength(32);

    // No device logs in with a credential registered under the old password.
    expect(await db.select().from(deviceCredentialsTable)).toEqual([]);

    // Old key set closed, not overwritten.
    const rows = await db.select().from(keysTable);
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.valid_to === null)).toHaveLength(1);

    // OPAQUE record replaced: old password fails, new one works.
    await expect(loginAndGetAuthKey(email, password)).rejects.toThrow();
    await expect(loginAndGetAuthKey(email, newPassword)).resolves.toBeDefined();

    // Every session from before is dead, the fresh one used for the change too.
    // Other devices are signed out (they lock); the changing one just logs in again.
    const ccOld = await callSigned(
      oldSession.sessionId,
      oldSession.authKey,
      "query",
      "user.heartbeat",
      undefined,
    );
    await expect(ccOld.user.heartbeat()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      message: SESSION_SIGNED_OUT,
    });
    const own = session()!;
    const ccOwn = await callSigned(
      own.sessionId,
      own.authKey,
      "query",
      "user.heartbeat",
      undefined,
    );
    const ownError = await ccOwn.user.heartbeat().catch((e: unknown) => e);
    expect(ownError).toMatchObject({ code: "UNAUTHORIZED" });
    expect(ownError).not.toMatchObject({ message: SESSION_SIGNED_OUT });
  });

  it("turns the secret key on, rotates it and turns it off, signing the other devices out", async () => {
    const { accountKey, account, recoveryKey: firstRecoveryKey } = await registerAndUnlock();
    const otherDevice = await loginAndGetAuthKey(email, password);
    const before = await activeKeySet();
    const firstKey = generateSecretKey();
    const newRecoveryKey = new Uint8Array(32).fill(5);

    const on = passwordChangeClient();
    await changeAccountSecretKey(on.trpc, on.attach, account, password, {
      currentKey: null,
      newKey: firstKey,
      recoveryKey: newRecoveryKey,
    });

    // The password alone no longer logs in; the new recovery key replaced the old one.
    await expect(loginAndGetAuthKey(email, password)).rejects.toThrow();
    const afterOn = await activeKeySet();
    expect(afterOn.recoveryVerifier).not.toBe(before.recoveryVerifier);
    expect(await unwrapAccountKeyWithRecoveryKey(newRecoveryKey, afterOn)).toEqual(accountKey);
    await expect(recoveryStart(firstRecoveryKey)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    const cc = await callSigned(
      otherDevice.sessionId,
      otherDevice.authKey,
      "query",
      "user.heartbeat",
      undefined,
    );
    await expect(cc.user.heartbeat()).rejects.toMatchObject({ message: SESSION_SIGNED_OUT });

    // Rotating logs in with the first key, which then stops working.
    const secondKey = generateSecretKey();
    const rotate = passwordChangeClient();
    await changeAccountSecretKey(rotate.trpc, rotate.attach, account, password, {
      currentKey: firstKey,
      newKey: secondKey,
      recoveryKey: new Uint8Array(32).fill(6),
    });
    const stale = passwordChangeClient();
    await expect(
      changeAccountSecretKey(stale.trpc, stale.attach, account, password, {
        currentKey: firstKey,
        newKey: null,
      }),
    ).rejects.toBeInstanceOf(WrongPasswordError);

    // Turning it off keeps the rotation's recovery key; the password alone logs in again.
    const afterRotate = await activeKeySet();
    const off = passwordChangeClient();
    await changeAccountSecretKey(off.trpc, off.attach, account, password, {
      currentKey: secondKey,
      newKey: null,
    });
    const afterOff = await activeKeySet();
    expect(afterOff).toMatchObject({
      recoveryKekSalt: afterRotate.recoveryKekSalt,
      encryptedAccountKeyRecovery: afterRotate.encryptedAccountKeyRecovery,
      recoveryVerifier: afterRotate.recoveryVerifier,
    });
    expect(await accountKeyViaLogin(email, password)).toEqual(accountKey);
  });

  /** `startRecovery` with the proof of `recoveryKey`: refused once its verifier is replaced. */
  async function recoveryStart(recoveryKey: Uint8Array) {
    const caller = createCaller(buildTestContext(undefined));
    const { registrationRequest } = await clientStartRegistration(newPassword, email);
    const recoveryAuthKey = toBase64(await deriveRecoveryAuthKey(recoveryKey));
    return await caller.recovery.startRecovery({ email, recoveryAuthKey, registrationRequest });
  }

  it("refuses a wrong current password without touching the account", async () => {
    const { account, material } = await registerAndUnlock();
    const { trpc, attach, session } = passwordChangeClient();

    await expect(
      changeAccountPassword(trpc, attach, account, material, "not my password", newPassword),
    ).rejects.toBeInstanceOf(WrongPasswordError);

    expect(session()).toBeUndefined();
    expect(await db.select().from(keysTable)).toHaveLength(1);
    await expect(loginAndGetAuthKey(email, password)).resolves.toBeDefined();
  });

  it("refuses when the email's account isn't this vault's", async () => {
    const { account, material } = await registerAndUnlock();
    const { trpc, attach, session } = passwordChangeClient();

    await expect(
      changeAccountPassword(
        trpc,
        attach,
        { ...account, userId: crypto.randomUUID() },
        material,
        password,
        newPassword,
      ),
    ).rejects.toBeInstanceOf(PasswordChangeFailedError);
    expect(session()).toBeUndefined();
    expect(await db.select().from(keysTable)).toHaveLength(1);
  });

  it("never sends either password, an export key or the device's wrap to the server", async () => {
    const { account, material } = await registerAndUnlock();
    const captured: CapturedCall[] = [];
    const { trpc, attach } = passwordChangeClient(captured);
    const before = await loginAndGetAuthKey(email, password);

    const changed = await changeAccountPassword(
      trpc,
      attach,
      account,
      material,
      password,
      newPassword,
    );
    // The registration's export key is every later login's too.
    const after = await loginAndGetAuthKey(email, newPassword);
    const secrets = [before.exportKey, after.exportKey].flatMap((key) => [
      Buffer.from(key).toString("base64"),
      Buffer.from(key).toString("hex"),
    ]);
    for (const wrap of [material, changed])
      secrets.push(wrap.encryptedAccountKey, wrap.passwordKekSalt);

    expect(captured.map((c) => c.path)).toEqual([
      "login.startLogin",
      "login.finishLogin",
      "user.startPasswordChange",
      "user.finishPasswordChange",
    ]);
    for (const call of captured) {
      const serialized = JSON.stringify(call.input);
      expect(serialized.includes(password), `password leaked in ${call.path}`).toBe(false);
      expect(serialized.includes(newPassword), `new password leaked in ${call.path}`).toBe(false);
      for (const secret of secrets)
        expect(serialized.includes(secret), `key material leaked in ${call.path}`).toBe(false);
    }
  });

  it("requires a fresh login", async () => {
    await register(email, password);
    const { sessionId, authKey } = await loginAndGetAuthKey(email, password);
    const key = `session:${sessionId}`;
    const stored = JSON.parse((await redis.get(key)) ?? "{}");
    stored.authenticatedAt = Date.now() - FRESH_AUTH_WINDOW_MS - 1_000;
    await redis.set(key, JSON.stringify(stored), "KEEPTTL");

    const { registrationRequest } = await clientStartRegistration(newPassword, email);
    const input = { email, registrationRequest };
    const cc = await callSigned(sessionId, authKey, "mutation", "user.startPasswordChange", input);
    await expect(cc.user.startPasswordChange(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses another user's email as the OPAQUE identifier", async () => {
    await register(email, password);
    await register("bob@example.com", password);
    const { sessionId, authKey } = await loginAndGetAuthKey(email, password);

    const { registrationRequest } = await clientStartRegistration(newPassword, "bob@example.com");
    const input = { email: "bob@example.com", registrationRequest };
    const cc = await callSigned(sessionId, authKey, "mutation", "user.startPasswordChange", input);
    await expect(cc.user.startPasswordChange(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  /** A password change taken up to its last call, with the server's wrap still to add. */
  async function startChange(accountKey: Uint8Array) {
    const { sessionId, authKey } = await loginAndGetAuthKey(email, password);
    const started = await clientStartRegistration(newPassword, email);
    const startInput = { email, registrationRequest: started.registrationRequest };
    const startCaller = await callSigned(
      sessionId,
      authKey,
      "mutation",
      "user.startPasswordChange",
      startInput,
    );
    const { attemptId, registrationResponse } =
      await startCaller.user.startPasswordChange(startInput);
    const { registrationRecord, exportKey } = await started.finish(registrationResponse);
    const serverKeyWrap = await wrapAccountKeyForServer(exportKey, accountKey);

    const finish = async (wrap = serverKeyWrap) => {
      const input = { attemptId, registrationRecord, serverKeyWrap: wrap };
      const caller = await callSigned(
        sessionId,
        authKey,
        "mutation",
        "user.finishPasswordChange",
        input,
      );
      return await caller.user.finishPasswordChange(input);
    };
    return { finish };
  }

  it("refuses to finish when the key set changed since the start", async () => {
    const { accountKey } = await register(email, password);
    const { finish } = await startChange(accountKey);

    await replaceActiveKeySet();

    await expect(finish()).rejects.toMatchObject({ code: "CONFLICT" });
    // The OPAQUE record stayed: the old password still logs in.
    await expect(loginAndGetAuthKey(email, password)).resolves.toBeDefined();
  });

  it("a change that fails leaves the old record and wrap working together", async () => {
    const { accountKey } = await register(email, password);
    const before = await activeKeySet();
    await register("bob@example.com", password);
    const { finish } = await startChange(accountKey);
    const [bobs] = (await db.select().from(keysTable)).filter((k) => k.userId !== before.userId);
    if (!bobs) throw new Error("no second key set");

    // A wrap that's already stored breaks the insert, inside the transaction.
    await expect(
      finish({
        encryptedAccountKey: bobs.encryptedAccountKey,
        accountKeyEncryptionNonce: bobs.accountKeyEncryptionNonce,
      }),
    ).rejects.toThrow();

    expect(await accountKeyViaLogin(email, password)).toEqual(accountKey);
    const own = await db.select().from(keysTable).where(eq(keysTable.userId, before.userId));
    expect(own).toEqual([before]);
  });

  it("refuses a device's password wrap as the server's", async () => {
    const { accountKey } = await register(email, password);
    const { finish } = await startChange(accountKey);
    const deviceWrap = await wrapGivenAccountKeyForPassword(newPassword, accountKey);

    await expect(finish(deviceWrap as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("two changes at once leave one active key set, opened by its own password only", async () => {
    const { account, accountKey, material } = await registerAndUnlock();
    const passwords = [newPassword, "another new master password"];

    const changes = await Promise.allSettled(
      passwords.map((next) => {
        const { trpc, attach } = passwordChangeClient();
        return changeAccountPassword(trpc, attach, account, material, password, next);
      }),
    );
    await redis.flushall();

    const rows = await db.select().from(keysTable);
    expect(rows.filter((r) => r.valid_to === null)).toHaveLength(1);
    const logins = await Promise.allSettled(
      [password, ...passwords].map((candidate) => accountKeyViaLogin(email, candidate)),
    );
    const opened = logins.filter((login) => login.status === "fulfilled");
    expect(opened.map((login) => login.value)).toEqual([accountKey]);
    expect(changes.filter((change) => change.status === "fulfilled").length).toBeLessThan(2);
  });

  it("purges closed key sets once the retention window has passed, never the active one", async () => {
    const { account, accountKey, material } = await registerAndUnlock();
    const { trpc, attach } = passwordChangeClient();
    await changeAccountPassword(trpc, attach, account, material, password, newPassword);

    const retentionMs = 14 * DAY_MS;
    expect(await purgeClosedKeySets(Date.now(), retentionMs)).toBe(0);
    expect(await db.select().from(keysTable)).toHaveLength(2);

    expect(await purgeClosedKeySets(Date.now() + retentionMs + 60_000, retentionMs)).toBe(1);
    expect(await db.select().from(keysTable)).toEqual([
      expect.objectContaining({ valid_to: null }),
    ]);
    expect(await accountKeyViaLogin(email, newPassword)).toEqual(accountKey);
  });
});
