import {
  createUserKeyPair,
  decryptXChaChaWithAAD,
  deriveRecoveryAuthKey,
  encryptXChaChaWithAAD,
  genKey,
  genSalt,
  hashRecoveryAuthKey,
  hkdf,
  retrievePRK,
  unwrapUserPrivateKey,
} from "@repo/crypto";
import { db, userKeyPairsTable, usersTable, vaultMembersTable, vaultsTable } from "@repo/db";
import { fromBase64, fromString, toBase64, UUIDV4_RE } from "@repo/util";
import { beforeEach, describe, expect, it } from "vitest";
import { redis } from "../../src/redis";
import { truncateAll } from "../setup/db-helpers";
import { clientStartRegistration } from "../setup/opaque-client";
import { buildTestContext } from "../setup/test-context";
import { createCaller, loginAndGetAuthKey } from "./_helpers";

// Spelled out here instead of imported, so a change to the wrap format in
// @repo/crypto shows up as a failure rather than passing silently.
const ACCOUNT_KEY_AAD = fromString("lutrel/account-key/v1");
const SERVER_ACCOUNT_KEY_AAD = fromString("lutrel/server-account-key/v1");
const vaultKeyAad = (vaultId: string, keyVersion: number) =>
  fromString(`lutrel/vault-key/v1/${vaultId}/${keyVersion}`);
const privateKeyAad = (keyVersion: number) =>
  fromString(`lutrel/user-private-key/v2/${keyVersion}`);

// Registers like the client but keeps the account, personal vault and recovery keys, so each
// unwrap path can be checked on its own.
async function registerCapturingKeys(email: string, password: string) {
  const caller = createCaller(buildTestContext(undefined));

  const started = await clientStartRegistration(password, email);
  const { registrationResponse } = await caller.register.startRegistration({
    email,
    registrationRequest: started.registrationRequest,
  });
  const { registrationRecord, exportKey } = await started.finish(registrationResponse);

  const recoveryKey = genKey();
  const recoveryKekSaltData = genSalt();
  const serverKek = await hkdf(exportKey, "serverAccountKey");
  const recoveryKek = await hkdf(recoveryKey, "recoveryRootKey", recoveryKekSaltData);
  const accountKey = genKey();
  const [encryptedAccountKey, accountKeyEncryptionNonce] = encryptXChaChaWithAAD(
    serverKek,
    accountKey,
    SERVER_ACCOUNT_KEY_AAD,
  );
  const [encryptedAccountKeyRecovery, accountKeyEncryptionNonceRecovery] = encryptXChaChaWithAAD(
    recoveryKek,
    accountKey,
    ACCOUNT_KEY_AAD,
  );

  const vaultId = crypto.randomUUID();
  const vaultKey = genKey();
  const [encryptedVaultKey, vaultKeyEncryptionNonce] = encryptXChaChaWithAAD(
    accountKey,
    vaultKey,
    vaultKeyAad(vaultId, 1),
  );
  const [encryptedMeta, metaEncryptionNonce] = encryptXChaChaWithAAD(
    vaultKey,
    JSON.stringify({ name: "Personal" }),
    fromString(`lutrel/vault-meta/v1/${vaultId}`),
  );
  const userKeyPair = createUserKeyPair(accountKey);

  await caller.register.finishRegistration({
    email,
    registrationRecord,
    userKeys: {
      recoveryKekSalt: toBase64(recoveryKekSaltData),
      recoveryVerifier: toBase64(
        await hashRecoveryAuthKey(await deriveRecoveryAuthKey(recoveryKey)),
      ),
      encryptedAccountKey,
      accountKeyEncryptionNonce,
      encryptedAccountKeyRecovery,
      accountKeyEncryptionNonceRecovery,
    },
    personalVault: {
      vaultId,
      keyVersion: 1,
      encryptedVaultKey,
      vaultKeyEncryptionNonce,
      encryptedMeta,
      metaEncryptionNonce,
      previousKeys: [],
    },
    userKeyPair,
  });

  return { accountKey, recoveryKey, vaultId, vaultKey, userKeyPair };
}

beforeEach(async () => {
  await truncateAll();
  await redis.flushall();
});

describe("opaque-flow — register + login round-trip (real crypto, real containers)", () => {
  const email = "alice@example.com";
  const password = "correct horse battery staple";

  it("accountKey decrypts identically via serverKek (the login's export key) and recoveryKek paths", async () => {
    const { accountKey, recoveryKey } = await registerCapturingKeys(email, password);

    const [user] = await db.select().from(usersTable);
    const stored = await db.query.keysTable.findFirst({ where: { userId: user!.userId } });
    expect(stored).toBeDefined();

    const { exportKey } = await loginAndGetAuthKey(email, password);
    const decryptedViaLogin = decryptXChaChaWithAAD(
      await hkdf(exportKey, "serverAccountKey"),
      stored!.encryptedAccountKey,
      stored!.accountKeyEncryptionNonce,
      SERVER_ACCOUNT_KEY_AAD,
    );

    const recoveryKek = await hkdf(
      recoveryKey,
      "recoveryRootKey",
      fromBase64(stored!.recoveryKekSalt),
    );
    const decryptedViaRecovery = decryptXChaChaWithAAD(
      recoveryKek,
      stored!.encryptedAccountKeyRecovery,
      stored!.accountKeyEncryptionNonceRecovery,
      ACCOUNT_KEY_AAD,
    );

    expect(Array.from(decryptedViaLogin)).toEqual(Array.from(accountKey));
    expect(Array.from(decryptedViaRecovery)).toEqual(Array.from(accountKey));

    // The two stored account-key wraps must use distinct nonces — the same key
    // encrypted twice with different KEKs must never reuse a nonce.
    expect(stored!.accountKeyEncryptionNonce).not.toBe(stored!.accountKeyEncryptionNonceRecovery);
  });

  it("the right password and the database alone don't open the stored wrap", async () => {
    await registerCapturingKeys(email, password);

    const [user] = await db.select().from(usersTable);
    const stored = await db.query.keysTable.findFirst({ where: { userId: user!.userId } });

    // Every salt in the row, in case the password KEK ever comes back as the server's.
    for (const salt of [stored!.recoveryKekSalt, stored!.recoveryVerifier]) {
      const passwordKek = await retrievePRK(password, fromBase64(salt), { t: 1, m: 8, p: 1 });
      for (const aad of [ACCOUNT_KEY_AAD, SERVER_ACCOUNT_KEY_AAD])
        expect(() =>
          decryptXChaChaWithAAD(
            passwordKek,
            stored!.encryptedAccountKey,
            stored!.accountKeyEncryptionNonce,
            aad,
          ),
        ).toThrow();
    }
  });

  it("registration creates the personal vault, and login hands back its key", async () => {
    const { accountKey, vaultId, vaultKey } = await registerCapturingKeys(email, password);

    const [user] = await db.select().from(usersTable);
    expect(await db.select().from(vaultsTable)).toEqual([
      expect.objectContaining({ vaultId, ownerId: user!.userId, kind: "personal", keyVersion: 1 }),
    ]);
    expect(await db.select().from(vaultMembersTable)).toEqual([
      expect.objectContaining({ vaultId, userId: user!.userId, role: "owner", keyVersion: 1 }),
    ]);

    const { vaultKeys } = await loginAndGetAuthKey(email, password);

    expect(vaultKeys).toEqual([
      expect.objectContaining({ vaultId, keyVersion: 1, kind: "personal", role: "owner" }),
    ]);
    const [wrap] = vaultKeys;
    expect(
      decryptXChaChaWithAAD(
        accountKey,
        wrap!.encryptedVaultKey,
        wrap!.vaultKeyEncryptionNonce,
        vaultKeyAad(vaultId, 1),
      ),
    ).toEqual(vaultKey);
  });

  it("registration stores the keypair, and login hands it back openable by the account key", async () => {
    const { accountKey, userKeyPair } = await registerCapturingKeys(email, password);

    const [user] = await db.select().from(usersTable);
    expect(await db.select().from(userKeyPairsTable)).toEqual([
      expect.objectContaining({ userId: user!.userId, ...userKeyPair }),
    ]);

    const { userKeyPair: returned } = await loginAndGetAuthKey(email, password);

    expect(returned).toEqual(userKeyPair);
    const privateKey = decryptXChaChaWithAAD(
      accountKey,
      returned.encryptedPrivateKey,
      returned.privateKeyEncryptionNonce,
      privateKeyAad(1),
    );
    expect(unwrapUserPrivateKey(accountKey, returned)).toEqual(privateKey);
  });

  it("login after register produces a working authKey + real-Redis session", async () => {
    await registerCapturingKeys(email, password);
    const { sessionId, authKey } = await loginAndGetAuthKey(email, password);

    expect(sessionId).toMatch(UUIDV4_RE);
    expect(authKey).toHaveLength(32);

    const sessionRaw = await redis.get(`session:${sessionId}`);
    expect(sessionRaw).toBeTruthy();
    const ttl = await redis.ttl(`session:${sessionId}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(24 * 60 * 60);
  });

  it("login succeeds when the email differs only in case / whitespace from registration", async () => {
    await registerCapturingKeys("Mixed.Case@Example.COM", password);
    const { sessionId } = await loginAndGetAuthKey("  mixed.case@example.com ", password);
    expect(sessionId).toMatch(UUIDV4_RE);
  });
});
