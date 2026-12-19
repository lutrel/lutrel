import {
  ACCOUNT_EVENT_DEVICE_AAD,
  createUserKeyPair,
  decryptRecordData,
  encryptRecordData,
  encryptVaultMeta,
  generateSecretKey,
  genKey,
  hkdf,
  openSealedVaultKey,
  rotateVaultKey,
  sealAnonymous,
  sealPendingRecovery,
  sealVaultKey,
  unwrapAccountKey,
  unwrapServerAccountKey,
  unwrapUserPrivateKey,
  unwrapVaultKey,
  verifyHmac,
  wipe,
  wrapAccountKey,
  wrapPreviousVaultKey,
  wrapVaultKey,
} from "@repo/crypto";
import type { MemberVault, PasswordKeySchema, VaultInvitation, VaultKeyUpdate } from "@repo/schema";
import { fromString, toBase64 } from "@repo/util";
import { beforeEach, describe, expect, it } from "vitest";
import { type StoredRecordCiphertext, secretsStore } from "./secrets-store";

/** Live references to the store's key buffers, so a test can check `lock()` zeros them in place. */
function peekBuffers() {
  // Element access reaches the private fields without a test hook on the shipped class.
  return {
    sessionSecret: secretsStore["serverKeys"]?.sessionSecret,
    authKey: secretsStore["serverKeys"]?.authKey,
    authSalt: secretsStore["serverKeys"]?.authSalt,
    accountKey: secretsStore["accountKey"],
    vaultKeys: [...secretsStore["vaultKeys"].values()],
    userPrivateKey: secretsStore["keyPair"]?.privateKey,
  };
}

const PERSONAL_ID = "0199a3c4-0000-7000-8000-00000000000a";
const WORK_ID = "0199a3c4-0000-7000-8000-00000000000b";

/** A vault as the server hands it out: the key wrapped under the account key, plus metadata. */
function memberVault(
  accountKey: Uint8Array,
  vaultKey: Uint8Array,
  vaultId: string,
  kind: MemberVault["kind"],
  name: string = kind,
): MemberVault {
  return {
    ...wrapVaultKey(accountKey, vaultKey, vaultId, 1),
    ...encryptVaultMeta(vaultKey, vaultId, { name }),
    previousKeys: [],
    kind,
    role: "owner",
  };
}

/** Fresh account + vault keys and their wraps, as the server would hand them out. */
function keyring() {
  const accountKey = genKey();
  const personalKey = genKey();
  const workKey = genKey();
  const wraps: MemberVault[] = [
    memberVault(accountKey, personalKey, PERSONAL_ID, "personal", "Personal"),
    memberVault(accountKey, workKey, WORK_ID, "shared", "Work"),
  ];
  return { accountKey, personalKey, workKey, wraps };
}

const RECORD_ID = "0199a3c4-0000-7000-8000-0000000000aa";

function decryptAs(
  [encryptedData, encryptionNonce]: readonly [string, string, ...unknown[]],
  vaultId: string,
  recordId = RECORD_ID,
): string {
  const bytes = secretsStore.decryptRecord({
    recordId,
    vaultId,
    cryptoVersion: 1,
    keyVersion: 1,
    version: 1,
    encryptedData,
    encryptionNonce,
    syncState: "pending",
  });
  return new TextDecoder().decode(bytes);
}

/** The context of a draft: only record and vault count. */
function draftContext(vaultId: string) {
  return {
    recordId: RECORD_ID,
    vaultId,
    cryptoVersion: 1,
    stage: "draft" as const,
    version: 1,
    keyVersion: 1,
    state: "live" as const,
  };
}

/** Unlock the store with a fresh keyring (biometric-style: account key set directly). */
function unlockWithKeyring() {
  const ring = keyring();
  secretsStore.unlockWithAccountKey(ring.accountKey.slice());
  secretsStore.loadVaultKeys(ring.wraps);
  return ring;
}

beforeEach(() => {
  secretsStore.lock();
});

describe("shipped surface", () => {
  it("has no test hook into the key buffers", () => {
    expect("_peekBuffers" in secretsStore).toBe(false);
  });
});

describe("unlockSession", () => {
  it("derives sessionSecret and authKey from sessionKey + authSalt (matches independent HKDF)", async () => {
    const sessionKey = genKey();
    const sessionKeyText = toBase64(sessionKey);
    const authSalt = genKey();

    await secretsStore.unlockSession("sid-1", sessionKey, authSalt);

    // Independent derivation: the store must use the same hkdf chain.
    const expectedSecret = await hkdf(fromString(sessionKeyText), "sessionSecret");
    const expectedAuthKey = await hkdf(expectedSecret, "sessionAuth", authSalt);

    // signRequest uses authKey for HMAC — verify with the independently-derived authKey.
    const signature = await secretsStore.signRequest("hello world");
    expect(await verifyHmac(expectedAuthKey, signature, "hello world")).toBe(true);
  });

  it("wipes the session key it was handed", async () => {
    const sessionKey = genKey();
    await secretsStore.unlockSession("sid-wiped", sessionKey, genKey());
    expect(sessionKey.every((b) => b === 0)).toBe(true);
  });

  it("stores sessionId on the store", async () => {
    await secretsStore.unlockSession("sid-42", genKey(), genKey());
    expect(secretsStore.sessionId).toBe("sid-42");
  });

  it("attaches nothing when the store is locked while it derives", async () => {
    const unlocking = secretsStore.unlockSession("sid-late", genKey(), genKey());
    secretsStore.lock();
    await unlocking;

    expect(secretsStore.hasServerSession).toBe(false);
    expect(secretsStore.sessionId).toBeUndefined();
    expect(peekBuffers().authKey).toBeUndefined();
  });
});

describe("unlockAccount", () => {
  it("unwraps the account key and wipes the passwordKek buffer", () => {
    const passwordKek = genKey();
    const { accountKey, wraps } = keyring();
    const [encrypted, nonce] = wrapAccountKey(passwordKek, accountKey);
    const kekCopy = passwordKek.slice();

    secretsStore.unlockAccount(kekCopy, encrypted, nonce);
    secretsStore.loadVaultKeys(wraps);

    expect(secretsStore.isVaultUnlocked).toBe(true);
    expect(Array.from(kekCopy).every((b) => b === 0)).toBe(true);
    expect(secretsStore.exportAccountKey()).toEqual(accountKey);
  });

  it("throws when the passwordKek is tampered (single byte flip), and wipes it anyway", () => {
    const passwordKek = genKey();
    const [encrypted, nonce] = wrapAccountKey(passwordKek, genKey());
    const tampered = passwordKek.slice();
    tampered[0] = tampered[0]! ^ 0x01;

    expect(() => secretsStore.unlockAccount(tampered, encrypted, nonce)).toThrow();
    expect(secretsStore.isVaultUnlocked).toBe(false);
    expect(tampered.every((b) => b === 0)).toBe(true);
  });
});

describe("replacing the account key", () => {
  it("wipes the previous account key buffer", () => {
    const first = genKey();
    secretsStore.unlockWithAccountKey(first);

    secretsStore.unlockWithAccountKey(genKey());

    expect(first.every((b) => b === 0)).toBe(true);
  });

  it("keeps the buffer when the same one is set again", () => {
    const key = genKey();
    const copy = key.slice();
    secretsStore.unlockWithAccountKey(key);

    secretsStore.unlockWithAccountKey(key);

    expect(key).toEqual(copy);
  });

  it("restoreSession leaves the store untouched when the bundle is malformed", async () => {
    await secretsStore.unlockSession("sid-live", genKey(), genKey());
    const { accountKey } = unlockWithKeyring();

    // A bundle persisted before the account key existed has no accountKeyB64.
    const legacy = {
      sessionId: "sid-old",
      authKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      authSaltB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    } as unknown as Parameters<typeof secretsStore.restoreSession>[0];

    expect(() => secretsStore.restoreSession(legacy)).toThrow();
    expect(secretsStore.sessionId).toBe("sid-live");
    expect(secretsStore.exportAccountKey()).toEqual(accountKey);
  });
});

describe("loadUserKeyPair", () => {
  it("needs the account key first", () => {
    expect(() => secretsStore.loadUserKeyPair(createUserKeyPair(genKey()))).toThrow(
      /SessionLocked/,
    );
  });

  it("holds the private key and exposes the public key it proves", () => {
    const accountKey = genKey();
    const keyPair = createUserKeyPair(accountKey);
    secretsStore.unlockWithAccountKey(accountKey);

    secretsStore.loadUserKeyPair(keyPair);

    expect(secretsStore.userPublicKey).toBe(keyPair.publicKey);
    expect(peekBuffers().userPrivateKey).toHaveLength(64);
  });

  it("rejects a keypair whose public key was swapped, and keeps nothing", () => {
    const accountKey = genKey();
    const keyPair = createUserKeyPair(accountKey);
    secretsStore.unlockWithAccountKey(accountKey);
    secretsStore.loadUserKeyPair(keyPair);
    const before = peekBuffers().userPrivateKey!;

    const swapped = { ...keyPair, publicKey: createUserKeyPair(genKey()).publicKey };
    expect(() => secretsStore.loadUserKeyPair(swapped)).toThrow("doesn't match");

    expect(secretsStore.userPublicKey).toBeUndefined();
    expect(peekBuffers().userPrivateKey).toBeUndefined();
    expect(before.every((b) => b === 0)).toBe(true);
  });

  it("rejects a keypair wrapped under another account key", () => {
    secretsStore.unlockWithAccountKey(genKey());
    expect(() => secretsStore.loadUserKeyPair(createUserKeyPair(genKey()))).toThrow();
    expect(secretsStore.userPublicKey).toBeUndefined();
  });

  it("userKeyVersion is the loaded keypair's, and throws without one", () => {
    const accountKey = genKey();
    secretsStore.unlockWithAccountKey(accountKey);
    expect(() => secretsStore.userKeyVersion).toThrow(/SessionLocked/);

    const keyPair = createUserKeyPair(accountKey);
    secretsStore.loadUserKeyPair(keyPair);

    expect(secretsStore.userKeyVersion).toBe(keyPair.keyVersion);
  });

  it("lockVault wipes the private key", () => {
    const accountKey = genKey();
    secretsStore.unlockWithAccountKey(accountKey);
    secretsStore.loadUserKeyPair(createUserKeyPair(accountKey));
    const privateKey = peekBuffers().userPrivateKey!;

    secretsStore.lockVault();

    expect(privateKey.every((b) => b === 0)).toBe(true);
    expect(secretsStore.userPublicKey).toBeUndefined();
  });
});

describe("openAccountEventDeviceName", () => {
  it("opens a name sealed to the loaded keypair, null for another version or key", async () => {
    const accountKey = genKey();
    const keyPair = createUserKeyPair(accountKey);
    secretsStore.unlockWithAccountKey(accountKey);
    secretsStore.loadUserKeyPair(keyPair);
    const seal = (publicKey: string) =>
      sealAnonymous(publicKey, fromString("Firefox on Linux"), ACCOUNT_EVENT_DEVICE_AAD);
    const sealed = await seal(keyPair.publicKey);

    expect(await secretsStore.openAccountEventDeviceName(sealed, 1)).toBe("Firefox on Linux");
    expect(await secretsStore.openAccountEventDeviceName(sealed, 2)).toBeNull();
    const other = await seal(createUserKeyPair(genKey()).publicKey);
    expect(await secretsStore.openAccountEventDeviceName(other, 1)).toBeNull();
  });

  it("throws without a keypair loaded", async () => {
    secretsStore.unlockWithAccountKey(genKey());
    await expect(secretsStore.openAccountEventDeviceName("sealed", 1)).rejects.toThrow(
      /SessionLocked/,
    );
  });
});

describe("loadVaultKeys", () => {
  it("needs the account key first", () => {
    expect(() => secretsStore.loadVaultKeys(keyring().wraps)).toThrow(/SessionLocked/);
  });

  it("the vault counts as unlocked only once the vault keys are loaded", () => {
    const { accountKey, wraps } = keyring();
    secretsStore.unlockWithAccountKey(accountKey);
    expect(secretsStore.isVaultUnlocked).toBe(false);

    secretsStore.loadVaultKeys(wraps);

    expect(secretsStore.isVaultUnlocked).toBe(true);
  });

  it("skips another vault whose wrap doesn't open and reports it", () => {
    const { accountKey, wraps } = keyring();
    const foreign = memberVault(genKey(), genKey(), WORK_ID, "shared");
    secretsStore.unlockWithAccountKey(accountKey);

    expect(secretsStore.loadVaultKeys([wraps[0]!, foreign])).toEqual([WORK_ID]);
    expect(secretsStore.isVaultUnlocked).toBe(true);
    expect(() =>
      secretsStore.encryptRecord({ recordId: RECORD_ID, vaultId: WORK_ID }, "x"),
    ).toThrow(/SessionLocked/);
  });

  it("refuses a personal vault whose wrap doesn't open and keeps nothing", () => {
    const { accountKey, wraps } = keyring();
    const foreign = memberVault(genKey(), genKey(), PERSONAL_ID, "personal");
    secretsStore.unlockWithAccountKey(accountKey);

    expect(() => secretsStore.loadVaultKeys([foreign, wraps[1]!])).toThrow();
    expect(secretsStore.isVaultUnlocked).toBe(false);
    expect(peekBuffers().vaultKeys).toEqual([]);
  });

  it("refuses a key list with two personal vaults", () => {
    const { accountKey, wraps } = keyring();
    secretsStore.unlockWithAccountKey(accountKey);

    expect(() =>
      secretsStore.loadVaultKeys([wraps[0]!, { ...wraps[1]!, kind: "personal" }]),
    ).toThrow(/personal vault/);
  });

  it("refuses a key list without a personal vault", () => {
    const { accountKey, wraps } = keyring();
    secretsStore.unlockWithAccountKey(accountKey);

    expect(() => secretsStore.loadVaultKeys([wraps[1]!])).toThrow(/personal vault/);
    expect(secretsStore.isVaultUnlocked).toBe(false);
  });

  it("rejects a key list that names a vault twice and keeps nothing", () => {
    const { accountKey, wraps } = keyring();
    secretsStore.unlockWithAccountKey(accountKey);

    expect(() => secretsStore.loadVaultKeys([...wraps, wraps[1]!])).toThrow(/Duplicate vault/);
    expect(secretsStore.isVaultUnlocked).toBe(false);
    expect(peekBuffers().vaultKeys).toEqual([]);
  });

  it("wipes the previously loaded vault keys when replacing them", () => {
    const { accountKey, wraps } = keyring();
    secretsStore.unlockWithAccountKey(accountKey);
    secretsStore.loadVaultKeys(wraps);
    const before = peekBuffers().vaultKeys;

    secretsStore.loadVaultKeys(wraps);

    expect(before.every((key) => key.every((b) => b === 0))).toBe(true);
    expect(secretsStore.isVaultUnlocked).toBe(true);
  });

  it("keeps the loaded keys when a replacement list's personal vault doesn't open", () => {
    const { accountKey, wraps } = keyring();
    secretsStore.unlockWithAccountKey(accountKey);
    secretsStore.loadVaultKeys(wraps);
    const sealed = secretsStore.encryptRecord({ recordId: RECORD_ID, vaultId: WORK_ID }, "kept");

    const foreign = memberVault(genKey(), genKey(), PERSONAL_ID, "personal");
    expect(() => secretsStore.loadVaultKeys([foreign, wraps[1]!])).toThrow();

    expect(secretsStore.isVaultUnlocked).toBe(true);
    expect(decryptAs(sealed, WORK_ID)).toBe("kept");
  });
});

describe("rotated vault keys", () => {
  /** The work vault at key version 3: its keys 1 and 2 each wrapped under their successor. */
  function rotatedTwice() {
    const ring = keyring();
    const key2 = genKey();
    const key3 = genKey();
    const work: MemberVault = {
      ...ring.wraps[1]!,
      ...wrapVaultKey(ring.accountKey, key3, WORK_ID, 3),
      ...encryptVaultMeta(key3, WORK_ID, { name: "Work" }),
      previousKeys: [
        wrapPreviousVaultKey(key2, ring.workKey, WORK_ID, 1),
        wrapPreviousVaultKey(key3, key2, WORK_ID, 2),
      ],
    };
    secretsStore.unlockWithAccountKey(ring.accountKey.slice());
    return { ...ring, key2, key3, wraps: [ring.wraps[0]!, work] };
  }

  function sealUnder(key: Uint8Array, keyVersion: number, data: string) {
    const context = { ...draftContext(WORK_ID), keyVersion };
    const [encryptedData, encryptionNonce] = encryptRecordData(key, context, data);
    return {
      recordId: RECORD_ID,
      vaultId: WORK_ID,
      cryptoVersion: 1,
      version: 1,
      keyVersion,
      encryptedData,
      encryptionNonce,
      syncState: "pending" as const,
    };
  }

  it("encrypt under the current key and open records of every earlier one", () => {
    const { wraps, workKey, key2 } = rotatedTwice();
    secretsStore.loadVaultKeys(wraps);

    expect(secretsStore.currentKeyVersion(WORK_ID)).toBe(3);
    const [, , keyVersion] = secretsStore.encryptRecord(
      { recordId: RECORD_ID, vaultId: WORK_ID },
      "x",
    );
    expect(keyVersion).toBe(3);
    for (const [key, version] of [
      [workKey, 1],
      [key2, 2],
    ] as const) {
      const row = sealUnder(key, version, `v${version}`);
      expect(new TextDecoder().decode(secretsStore.decryptRecord(row))).toBe(`v${version}`);
    }
    // The worker gets every version.
    expect([...secretsStore.exportVaultKeysForWorker().keys()].sort()).toEqual(
      [`${PERSONAL_ID}/1`, `${WORK_ID}/1`, `${WORK_ID}/2`, `${WORK_ID}/3`].sort(),
    );
  });

  it("stop at a link that doesn't open: only the history below it stays closed", () => {
    const { wraps, workKey, key2 } = rotatedTwice();
    const work = wraps[1]!;
    const broken = {
      ...work,
      previousKeys: [work.previousKeys[0]!, { ...work.previousKeys[0]!, keyVersion: 2 }],
    };
    secretsStore.loadVaultKeys([wraps[0]!, broken]);

    expect(() => secretsStore.decryptRecord(sealUnder(key2, 2, "x"))).toThrow();
    expect(() => secretsStore.decryptRecord(sealUnder(workKey, 1, "x"))).toThrow();
    expect(secretsStore.currentKeyVersion(WORK_ID)).toBe(3);
  });

  it("stop at a missing link: the history below it stays closed", () => {
    const { wraps, workKey, key2 } = rotatedTwice();
    const work = wraps[1]!;
    secretsStore.loadVaultKeys([wraps[0]!, { ...work, previousKeys: [work.previousKeys[0]!] }]);

    expect(() => secretsStore.decryptRecord(sealUnder(key2, 2, "x"))).toThrow();
    expect(() => secretsStore.decryptRecord(sealUnder(workKey, 1, "x"))).toThrow();
  });

  it("rotateVaultKey makes the next version, the current key wrapped under it", async () => {
    const { wraps } = unlockWithKeyring();
    const rotated = await secretsStore.rotateVaultKey(wraps[1]!);

    expect(rotated).toMatchObject({
      vaultId: WORK_ID,
      keyVersion: 2,
      previousKey: { keyVersion: 1 },
    });
    secretsStore.loadVaultKeys([
      wraps[0]!,
      { ...wraps[1]!, ...rotated, previousKeys: [rotated.previousKey] },
    ]);
    expect(secretsStore.currentKeyVersion(WORK_ID)).toBe(2);
    expect(secretsStore.decryptVaultMeta({ ...wraps[1]!, ...rotated })).toEqual({ name: "Work" });
  });
});

describe("decryptVaultMeta / encryptVaultMeta", () => {
  it("opens each vault's metadata with its own key", () => {
    const { wraps } = unlockWithKeyring();

    expect(secretsStore.decryptVaultMeta(wraps[0]!)).toEqual({ name: "Personal" });
    expect(secretsStore.decryptVaultMeta(wraps[1]!)).toEqual({ name: "Work" });
  });

  it("refuses metadata moved to another vault", () => {
    const { wraps } = unlockWithKeyring();
    const swapped = { ...wraps[1]!, vaultId: PERSONAL_ID };

    expect(() => secretsStore.decryptVaultMeta(swapped)).toThrow();
  });

  it("round-trips new metadata", () => {
    unlockWithKeyring();
    const meta = secretsStore.encryptVaultMeta(WORK_ID, { name: "Job", color: "red" });

    expect(secretsStore.decryptVaultMeta({ vaultId: WORK_ID, ...meta })).toEqual({
      name: "Job",
      color: "red",
    });
  });
});

describe("signRequest", () => {
  it("throws when the session is not unlocked", async () => {
    await expect(secretsStore.signRequest("any")).rejects.toThrow(/SessionLocked/);
  });

  it("produces a HMAC that verifies against the derived authKey", async () => {
    const sessionKey = genKey();
    const sessionKeyText = toBase64(sessionKey);
    const authSalt = genKey();
    await secretsStore.unlockSession("sid", sessionKey, authSalt);

    const message = "mutation\n/record.create\n123\n{}";
    const sig = await secretsStore.signRequest(message);

    const sessionSecret = await hkdf(fromString(sessionKeyText), "sessionSecret");
    const authKey = await hkdf(sessionSecret, "sessionAuth", authSalt);
    expect(await verifyHmac(authKey, sig, message)).toBe(true);
  });
});

describe("encryptRecord / decryptRecord", () => {
  it("throws when the vault is locked", () => {
    expect(() =>
      secretsStore.encryptRecord({ recordId: RECORD_ID, vaultId: PERSONAL_ID }, "data"),
    ).toThrow(/SessionLocked/);
    expect(() => decryptAs(["x", "y"], PERSONAL_ID)).toThrow(/SessionLocked/);
  });

  it("round-trips in each vault", () => {
    unlockWithKeyring();

    for (const vaultId of [PERSONAL_ID, WORK_ID]) {
      const sealed = secretsStore.encryptRecord({ recordId: RECORD_ID, vaultId }, "hello");
      expect(decryptAs(sealed, vaultId)).toBe("hello");
    }
  });

  it("encrypts under the record's vault key, bound to record and vault", () => {
    const { workKey } = unlockWithKeyring();

    const [enc, nonce] = secretsStore.encryptRecord(
      { recordId: RECORD_ID, vaultId: WORK_ID },
      "hello",
    );

    expect(
      new TextDecoder().decode(decryptRecordData(workKey, draftContext(WORK_ID), enc, nonce)),
    ).toBe("hello");
    expect(() => decryptAs([enc, nonce], PERSONAL_ID)).toThrow();
    expect(() => decryptAs([enc, nonce], WORK_ID, crypto.randomUUID())).toThrow();
  });

  it("refuses a vault it holds no key for", () => {
    unlockWithKeyring();
    expect(() =>
      secretsStore.encryptRecord({ recordId: RECORD_ID, vaultId: crypto.randomUUID() }, "x"),
    ).toThrow(/SessionLocked/);
  });

  it("defaults new records to the personal vault", () => {
    unlockWithKeyring();
    expect(secretsStore.defaultVaultId).toBe(PERSONAL_ID);
  });

  it("biometric unlock does not enable signRequest (no authKey)", async () => {
    unlockWithKeyring();
    await expect(secretsStore.signRequest("x")).rejects.toThrow(/SessionLocked/);
  });
});

describe("lock", () => {
  it("clears sessionId and disables signing + record decryption", async () => {
    await secretsStore.unlockSession("sid", genKey(), genKey());
    unlockWithKeyring();

    expect(secretsStore.isVaultUnlocked).toBe(true);
    expect(secretsStore.sessionId).toBe("sid");

    secretsStore.lock();

    expect(secretsStore.sessionId).toBeUndefined();
    expect(secretsStore.isVaultUnlocked).toBe(false);
    await expect(secretsStore.signRequest("x")).rejects.toThrow(/SessionLocked/);
    expect(() =>
      secretsStore.encryptRecord({ recordId: RECORD_ID, vaultId: PERSONAL_ID }, "x"),
    ).toThrow(/SessionLocked/);
  });

  it("wipes every internal buffer (session keys, account key, vault keys)", async () => {
    const authSalt = genKey();
    const { accountKey, wraps } = keyring();

    await secretsStore.unlockSession("sid", genKey(), authSalt);
    secretsStore.unlockWithAccountKey(accountKey);
    secretsStore.loadVaultKeys(wraps);

    // Grab live references to every internal buffer before lock().
    const internal = peekBuffers();
    expect(internal.sessionSecret).toBeDefined();
    expect(internal.authKey).toBeDefined();
    expect(internal.authSalt).toBeDefined();
    expect(internal.accountKey).toBeDefined();
    expect(internal.vaultKeys).toHaveLength(2);

    secretsStore.lock();

    // Every internal buffer must be zeroed in place.
    const zeroed = (buf: Uint8Array) => buf.every((b) => b === 0);
    expect(zeroed(internal.sessionSecret!)).toBe(true);
    expect(zeroed(internal.authKey!)).toBe(true);
    expect(zeroed(internal.authSalt!)).toBe(true);
    expect(zeroed(internal.accountKey!)).toBe(true);
    expect(internal.vaultKeys.every(zeroed)).toBe(true);

    // The input buffers we still hold references to are the same memory and
    // are therefore zeroed too.
    expect(zeroed(authSalt)).toBe(true);
    expect(zeroed(accountKey)).toBe(true);
  });

  it("lockVault wipes the account and vault keys but keeps the session", async () => {
    await secretsStore.unlockSession("sid", genKey(), genKey());
    unlockWithKeyring();
    const internal = peekBuffers();

    secretsStore.lockVault();

    expect(secretsStore.isVaultUnlocked).toBe(false);
    expect(internal.accountKey!.every((b) => b === 0)).toBe(true);
    expect(internal.vaultKeys.every((key) => key.every((b) => b === 0))).toBe(true);
    expect(secretsStore.sessionId).toBe("sid");
    await expect(secretsStore.signRequest("x")).resolves.toBeDefined();
  });

  it("is idempotent (calling lock twice does not throw)", () => {
    expect(() => {
      secretsStore.lock();
      secretsStore.lock();
    }).not.toThrow();
  });
});

describe("OPAQUE password", () => {
  it("hands out copies and wipes the kept buffer on clear", () => {
    expect(secretsStore.hasOpaquePassword).toBe(false);
    const kept = new Uint8Array([1, 2, 3]);
    secretsStore.keepOpaquePassword(kept);
    const copy = secretsStore.copyOpaquePassword();
    expect(copy).toEqual(new Uint8Array([1, 2, 3]));
    expect(copy).not.toBe(kept);
    secretsStore.clearOpaquePassword();
    expect(kept).toEqual(new Uint8Array(3));
    expect(copy).toEqual(new Uint8Array([1, 2, 3]));
    expect(secretsStore.copyOpaquePassword()).toBeUndefined();
  });

  it("wipes the previous one when another is kept", () => {
    const first = new Uint8Array([1]);
    secretsStore.keepOpaquePassword(first);
    secretsStore.keepOpaquePassword(new Uint8Array([2]));
    expect(first).toEqual(new Uint8Array(1));
    expect(secretsStore.copyOpaquePassword()).toEqual(new Uint8Array([2]));
    secretsStore.clearOpaquePassword();
  });

  it("keeps the buffer and its password keys when the same one is kept again", () => {
    const passwordKeys: PasswordKeySchema = {
      passwordKekParams: { t: 3, m: 65536, p: 1 },
      passwordKekSalt: toBase64(genKey()),
      encryptedAccountKey: "",
      accountKeyEncryptionNonce: "",
    };
    const kept = new Uint8Array([1, 2, 3]);
    secretsStore.keepOpaquePassword(kept, passwordKeys);

    secretsStore.keepOpaquePassword(kept);

    expect(kept).toEqual(new Uint8Array([1, 2, 3]));
    expect(secretsStore.keptPasswordKeys(new Uint8Array([1, 2, 3]))).toBe(passwordKeys);
    // Another password's login must not take this password's wrap.
    expect(secretsStore.keptPasswordKeys(new Uint8Array([1, 2, 4]))).toBeUndefined();
    secretsStore.clearOpaquePassword();
    expect(secretsStore.keptPasswordKeys(new Uint8Array([1, 2, 3]))).toBeUndefined();
  });

  it("keeps a copy of the secret key it was derived with, for that password only", () => {
    const secretKey = generateSecretKey();
    const saved = secretKey.slice();
    secretsStore.keepOpaquePassword(new Uint8Array([1, 2, 3]), undefined, secretKey);
    wipe(secretKey);

    const kept = secretsStore.keptSecretKey(new Uint8Array([1, 2, 3]));
    expect(kept).toEqual(saved);
    kept?.fill(0);
    expect(secretsStore.keptSecretKey(new Uint8Array([1, 2, 3]))).toEqual(saved);
    expect(secretsStore.keptSecretKey(new Uint8Array([1, 2, 4]))).toBeUndefined();

    secretsStore.keepOpaquePassword(new Uint8Array([5]));
    expect(secretsStore.keptSecretKey(new Uint8Array([5]))).toBeNull();
    secretsStore.clearOpaquePassword();
    expect(secretsStore.keptSecretKey(new Uint8Array([5]))).toBeUndefined();
  });

  it("lock() wipes it", () => {
    const kept = new Uint8Array([1, 2, 3]);
    secretsStore.keepOpaquePassword(kept);
    secretsStore.lock();
    expect(secretsStore.hasOpaquePassword).toBe(false);
    expect(kept).toEqual(new Uint8Array(3));
  });
});

describe("exportPersistableBundle / restoreSession", () => {
  it("throws while the vault is locked, even with a server session", async () => {
    expect(() => secretsStore.exportPersistableBundle()).toThrow(/SessionLocked/);

    await secretsStore.unlockSession("sid", genKey(), genKey());
    expect(() => secretsStore.exportPersistableBundle()).toThrow(/SessionLocked/);
  });

  it("exports only the account key without a server session (local / offline)", () => {
    const { accountKey } = unlockWithKeyring();

    const bundle = secretsStore.exportPersistableBundle();
    expect(bundle).toEqual({ accountKeyB64: toBase64(accountKey) });

    secretsStore.lock();
    secretsStore.restoreSession(bundle);
    expect(secretsStore.hasServerSession).toBe(false);
  });

  it("round-trips: a restored store signs and, after reloading vault keys, decrypts (no OPAQUE/Argon2)", async () => {
    const sessionKey = genKey();
    const sessionKeyText = toBase64(sessionKey);
    const authSalt = genKey();
    const authSaltCopy = authSalt.slice(); // lock() will zero the stored authSalt

    await secretsStore.unlockSession("sid-persist", sessionKey, authSalt);
    const { wraps } = unlockWithKeyring();

    // Capture a record ciphertext under the live session before exporting.
    const sealed = secretsStore.encryptRecord(
      { recordId: RECORD_ID, vaultId: PERSONAL_ID },
      "secret-data",
    );

    const bundle = secretsStore.exportPersistableBundle();
    expect(Object.keys(bundle).sort()).toEqual(["accountKeyB64", "server"]);
    expect(bundle.server?.sessionId).toBe("sid-persist");
    expect(Object.keys(bundle.server ?? {}).sort()).toEqual([
      "authKeyB64",
      "authSaltB64",
      "sessionId",
    ]);

    secretsStore.lock();
    await expect(secretsStore.signRequest("x")).rejects.toThrow(/SessionLocked/);

    secretsStore.restoreSession(bundle);
    expect(secretsStore.sessionId).toBe("sid-persist");
    expect(secretsStore.hasServerSession).toBe(true);

    // signRequest verifies against the independently-derived authKey
    const message = "query\n/user.heartbeat\n123\nabc\n{}";
    const sessionSecret = await hkdf(fromString(sessionKeyText), "sessionSecret");
    const expectedAuthKey = await hkdf(sessionSecret, "sessionAuth", authSaltCopy);
    const sig = await secretsStore.signRequest(message);
    expect(await verifyHmac(expectedAuthKey, sig, message)).toBe(true);

    // Vault keys come from the local DB, unwrapped with the restored account key.
    expect(secretsStore.isVaultUnlocked).toBe(false);
    secretsStore.loadVaultKeys(wraps);
    expect(decryptAs(sealed, PERSONAL_ID)).toBe("secret-data");
  });

  it("restoring a bundle without a server session drops the one attached before", async () => {
    const { accountKey } = unlockWithKeyring();
    await secretsStore.unlockSession("sid-old", genKey(), genKey());

    secretsStore.restoreSession({ accountKeyB64: toBase64(accountKey) });

    expect(secretsStore.hasServerSession).toBe(false);
    await expect(secretsStore.signRequest("x")).rejects.toThrow(/SessionLocked/);
  });
});

describe("detachServer", () => {
  it("wipes the server session keys in place and keeps the vault unlocked", async () => {
    await secretsStore.unlockSession("sid", genKey(), genKey());
    unlockWithKeyring();
    const { sessionSecret, authKey, authSalt } = peekBuffers();

    secretsStore.detachServer();

    expect(secretsStore.hasServerSession).toBe(false);
    expect(secretsStore.sessionId).toBeUndefined();
    for (const buffer of [sessionSecret, authKey, authSalt]) {
      expect(buffer?.every((b) => b === 0)).toBe(true);
    }
    expect(secretsStore.isVaultUnlocked).toBe(true);
    expect(
      decryptAs(
        secretsStore.encryptRecord({ recordId: RECORD_ID, vaultId: PERSONAL_ID }, "x"),
        PERSONAL_ID,
      ),
    ).toBe("x");
  });
});

describe("exportVaultKeysForWorker / exportAccountKey", () => {
  it("throw when the vault is locked", () => {
    expect(() => secretsStore.exportVaultKeysForWorker()).toThrow(/SessionLocked/);
    expect(() => secretsStore.exportAccountKey()).toThrow(/SessionLocked/);
  });

  it("return copies (mutation does not affect internal state)", () => {
    const { accountKey, personalKey, workKey } = unlockWithKeyring();

    const exportedVaults = secretsStore.exportVaultKeysForWorker();
    const exportedAccount = secretsStore.exportAccountKey();
    expect(exportedVaults).toEqual(
      new Map([
        [`${PERSONAL_ID}/1`, personalKey],
        [`${WORK_ID}/1`, workKey],
      ]),
    );
    expect(exportedAccount).toEqual(accountKey);

    for (const key of exportedVaults.values()) key.fill(0);
    exportedAccount.fill(0);

    const sealed = secretsStore.encryptRecord({ recordId: RECORD_ID, vaultId: WORK_ID }, "hi");
    expect(decryptAs(sealed, WORK_ID)).toBe("hi");
    expect(secretsStore.exportAccountKey()).toEqual(accountKey);
  });
});

describe("rewrapAccountKey", () => {
  it("wraps the in-memory account key under a new KEK", () => {
    const { accountKey } = unlockWithKeyring();
    const newKek = genKey();

    const [encrypted, nonce] = secretsStore.rewrapAccountKey(newKek);

    expect(unwrapAccountKey(newKek, encrypted, nonce)).toEqual(accountKey);
  });

  it("throws when locked", () => {
    expect(() => secretsStore.rewrapAccountKey(genKey())).toThrow(/SessionLocked/);
  });
});

describe("wrapAccountKeyForServer", () => {
  it("wraps the in-memory account key under the export key, and keeps it unlocked", async () => {
    const { accountKey } = unlockWithKeyring();
    const exportKey = genKey();

    const wrap = await secretsStore.wrapAccountKeyForServer(exportKey);

    expect(await unwrapServerAccountKey(exportKey, wrap)).toEqual(accountKey);
    expect(secretsStore.exportAccountKey()).toEqual(accountKey);
  });

  it("never wraps zeros when the vault locks meanwhile", async () => {
    const accountKey = unlockWithKeyring().accountKey.slice();
    const exportKey = genKey();

    const wrapping = secretsStore.wrapAccountKeyForServer(exportKey);
    secretsStore.lock();

    expect(await unwrapServerAccountKey(exportKey, await wrapping)).toEqual(accountKey);
  });

  it("throws when locked", async () => {
    await expect(secretsStore.wrapAccountKeyForServer(genKey())).rejects.toThrow(/SessionLocked/);
  });
});

describe("concurrent unlockSession calls (last write wins)", () => {
  it("does not corrupt state when two unlocks race", async () => {
    const saltA = genKey();
    const saltB = genKey();
    await Promise.all([
      secretsStore.unlockSession("sidA", genKey(), saltA),
      secretsStore.unlockSession("sidB", genKey(), saltB),
    ]);
    // store is in a consistent unlocked state — signing must work
    const sig = await secretsStore.signRequest("ping");
    expect(sig.length).toBeGreaterThan(0);
    // sessionId reflects one of the two attempts (whichever wrote last to the field)
    expect(["sidA", "sidB"]).toContain(secretsStore.sessionId);
  });
});

describe("lockEpoch", () => {
  it("changes on every lock, and not on detaching the server", async () => {
    unlockWithKeyring();
    const before = secretsStore.lockEpoch;

    await secretsStore.unlockSession("sid", genKey(), genKey());
    secretsStore.detachServer();
    expect(secretsStore.lockEpoch).toBe(before);

    secretsStore.lock();
    const afterLock = secretsStore.lockEpoch;
    expect(afterLock).not.toBe(before);

    unlockWithKeyring();
    secretsStore.lockVault();
    expect(secretsStore.lockEpoch).not.toBe(afterLock);
  });
});

describe("sharing (ADR 0001 D7)", () => {
  /** Another user: a keypair and its private key. */
  function otherUser() {
    const accountKey = genKey();
    const keyPair = createUserKeyPair(accountKey);
    const privateKey = unwrapUserPrivateKey(accountKey, keyPair);
    return { keyPair, secret: { privateKey, publicKey: keyPair.publicKey } };
  }

  function unlockAsMember() {
    const ring = unlockWithKeyring();
    const keyPair = createUserKeyPair(ring.accountKey);
    secretsStore.loadUserKeyPair(keyPair);
    return { ...ring, keyPair };
  }

  it("seals a vault's current key to a public key from this user's keypair", async () => {
    const { workKey, keyPair } = unlockAsMember();
    const bob = otherUser();

    const { sealedVaultKey, keyVersion } = await secretsStore.sealVaultKeyTo(WORK_ID, bob.keyPair);

    expect(keyVersion).toBe(1);
    expect(
      await openSealedVaultKey(bob.secret, keyPair.publicKey, sealedVaultKey, WORK_ID, 1),
    ).toEqual(workKey);
  });

  it("rotateVaultKey seals the new key to every member given", async () => {
    const { accountKey, wraps, keyPair } = unlockAsMember();
    const bob = otherUser();

    const rotated = await secretsStore.rotateVaultKey(wraps[1]!, [
      { userId: "bob", publicKey: bob.keyPair },
    ]);

    expect(rotated.memberKeys).toMatchObject([{ userId: "bob", recipientKeyVersion: 1 }]);
    const opened = await openSealedVaultKey(
      bob.secret,
      keyPair.publicKey,
      rotated.memberKeys[0]!.sealedVaultKey,
      WORK_ID,
      2,
    );
    expect(opened).toEqual(unwrapVaultKey(accountKey, rotated));
  });

  it("rotateVaultKey refuses to seal the personal vault's key to anyone", async () => {
    const { wraps } = unlockAsMember();

    const bob = [{ userId: "bob", publicKey: otherUser().keyPair }];

    await expect(secretsStore.rotateVaultKey(wraps[0]!, bob)).rejects.toThrow("personal vault");
    await expect(
      secretsStore.rotateVaultKey({ ...wraps[0]!, kind: "shared" }, bob),
    ).rejects.toThrow("personal vault");
  });

  it("refuses to seal or rotate without the keys it needs", async () => {
    const { wraps } = unlockWithKeyring();
    await expect(secretsStore.sealVaultKeyTo(WORK_ID, otherUser().keyPair)).rejects.toThrow(
      /SessionLocked/,
    );

    secretsStore.lockVault();

    await expect(secretsStore.rotateVaultKey(wraps[1]!)).rejects.toThrow(/SessionLocked/);
  });

  describe("openInvitation", () => {
    async function invitation(sender = otherUser(), vaultKey = genKey()) {
      const vaultId = "0199a3c4-0000-7000-8000-0000000000cc";
      const keyPair = secretsStore.userPublicKey!;
      const invite: VaultInvitation = {
        vaultId,
        role: "write",
        keyVersion: 1,
        recipientKeyVersion: 1,
        sealedVaultKey: await sealVaultKey(sender.secret, keyPair, vaultKey, vaultId, 1),
        sender: { userId: "alice", email: "alice@example.com", ...sender.keyPair },
        ...encryptVaultMeta(vaultKey, vaultId, { name: "Team" }),
      };
      return { invite, vaultKey, sender };
    }

    it("opens the key from the inviter, reads the vault's name and wraps it for the user", async () => {
      const { accountKey } = unlockAsMember();
      const { invite, vaultKey } = await invitation();

      const { meta, wrap } = await secretsStore.openInvitation(invite);

      expect(meta).toEqual({ name: "Team" });
      expect(wrap).toMatchObject({ vaultId: invite.vaultId, keyVersion: 1 });
      expect(unwrapVaultKey(accountKey, wrap)).toEqual(vaultKey);
    });

    it("refuses a key sealed by someone other than the named sender", async () => {
      unlockAsMember();
      const { invite } = await invitation();
      const forger = otherUser();

      await expect(
        secretsStore.openInvitation({ ...invite, sender: { ...invite.sender, ...forger.keyPair } }),
      ).rejects.toThrow();
    });

    it("refuses while locked, and without a keypair", async () => {
      const { accountKey } = unlockAsMember();
      const { invite } = await invitation();
      secretsStore.lockVault();

      await expect(secretsStore.openInvitation(invite)).rejects.toThrow(/SessionLocked/);
      secretsStore.unlockWithAccountKey(accountKey.slice());
      await expect(secretsStore.openInvitation(invite)).rejects.toThrow(/SessionLocked/);
    });

    it("refuses a box sealed to another keypair version", async () => {
      unlockAsMember();
      const { invite } = await invitation();

      await expect(
        secretsStore.openInvitation({ ...invite, recipientKeyVersion: 2 }),
      ).rejects.toThrow("another keypair");
    });
  });

  describe("openKeyUpdate", () => {
    /** Another member rotates the work vault (twice by default) and seals the result to us. */
    async function rotatedBy(workKey: Uint8Array, rotations = 2) {
      const sender = otherUser();
      const senderAccountKey = genKey();
      let key = workKey;
      const links = [];
      for (let version = 1; version <= rotations; version++) {
        const next = rotateVaultKey(senderAccountKey, key, WORK_ID, version, { name: "Work" });
        links.push(next.previousKey);
        key = unwrapVaultKey(senderAccountKey, next);
      }
      const keyVersion = rotations + 1;
      const update: VaultKeyUpdate = {
        vaultId: WORK_ID,
        keyVersion,
        recipientKeyVersion: 1,
        sealedVaultKey: await sealVaultKey(
          sender.secret,
          secretsStore.userPublicKey!,
          key,
          WORK_ID,
          keyVersion,
        ),
        sender: { userId: "alice", ...sender.keyPair },
        links,
      };
      return { update, newKey: key, sender };
    }

    it("opens the new key, follows the chain down to the held key and wraps it", async () => {
      const { accountKey, workKey } = unlockAsMember();
      const { update, newKey } = await rotatedBy(workKey);

      const wrap = await secretsStore.openKeyUpdate(update);

      expect(wrap).toMatchObject({ vaultId: WORK_ID, keyVersion: 3 });
      expect(unwrapVaultKey(accountKey, wrap)).toEqual(newKey);
    });

    it("refuses a key whose chain doesn't lead to the held one (not this vault's)", async () => {
      unlockAsMember();
      // Chained from a key this user never had: e.g. a server inventing a vault key.
      const { update } = await rotatedBy(genKey());

      await expect(secretsStore.openKeyUpdate(update)).rejects.toThrow();
    });

    it("refuses a chain with a missing link", async () => {
      const { workKey } = unlockAsMember();
      const { update } = await rotatedBy(workKey);

      await expect(
        secretsStore.openKeyUpdate({ ...update, links: update.links.slice(1) }),
      ).rejects.toThrow("missing");
    });

    it("refuses a chain missing its newest link", async () => {
      const { workKey } = unlockAsMember();
      const { update } = await rotatedBy(workKey);

      await expect(
        secretsStore.openKeyUpdate({ ...update, links: update.links.slice(0, 1) }),
      ).rejects.toThrow("missing");
    });

    it("refuses while locked", async () => {
      const { workKey } = unlockAsMember();
      const { update } = await rotatedBy(workKey);
      secretsStore.lockVault();

      await expect(secretsStore.openKeyUpdate(update)).rejects.toThrow(/SessionLocked/);
    });

    it("refuses a key not newer than the held one", async () => {
      const { workKey } = unlockAsMember();
      const { update } = await rotatedBy(workKey);

      await expect(secretsStore.openKeyUpdate({ ...update, keyVersion: 1 })).rejects.toThrow(
        "newer",
      );
    });
  });

  it("decryptWithWrap opens rows of a vault whose key isn't loaded, and nothing else", () => {
    const { accountKey } = unlockAsMember();
    const lostKey = genKey();
    const lostId = "0199a3c4-0000-7000-8000-0000000000dd";
    const lost = memberVault(accountKey, lostKey, lostId, "shared", "Lost");
    const [encryptedData, encryptionNonce] = encryptRecordData(
      lostKey,
      draftContext(lostId),
      "rescued",
    );
    const row = {
      recordId: RECORD_ID,
      vaultId: lostId,
      cryptoVersion: 1,
      version: 1,
      keyVersion: 1,
      syncState: "pending" as const,
    };

    const {
      meta,
      rows: [opened, wrongKey],
    } = secretsStore.decryptWithWrap(lost, [
      { ...row, encryptedData, encryptionNonce },
      { ...row, keyVersion: 7, encryptedData, encryptionNonce },
    ]);

    expect(meta).toEqual({ name: "Lost" });
    expect(new TextDecoder().decode(opened!)).toBe("rescued");
    expect(wrongKey).toBeNull();
    // Not loaded as a side effect.
    expect(() => secretsStore.currentKeyVersion(lostId)).toThrow();
  });

  it("decryptWithWrap resolves null for metadata or a row that doesn't open", () => {
    const { accountKey } = unlockAsMember();
    const lostId = "0199a3c4-0000-7000-8000-0000000000dd";
    const lost = {
      ...memberVault(accountKey, genKey(), lostId, "shared"),
      ...encryptVaultMeta(genKey(), lostId, { name: "Other key" }),
    };
    const [encryptedData, encryptionNonce] = encryptRecordData(
      genKey(),
      draftContext(lostId),
      "unreadable",
    );

    const { meta, rows } = secretsStore.decryptWithWrap(lost, [
      {
        recordId: RECORD_ID,
        vaultId: lostId,
        cryptoVersion: 1,
        version: 1,
        keyVersion: 1,
        syncState: "pending",
        encryptedData,
        encryptionNonce,
      },
    ]);

    expect(meta).toBeNull();
    expect(rows).toEqual([null]);
    secretsStore.lockVault();
    expect(() => secretsStore.decryptWithWrap(lost, [])).toThrow(/SessionLocked/);
  });
});

describe("account key operations", () => {
  it("openPendingRecovery opens what the account key sealed, and throws while locked", () => {
    const sealed = sealPendingRecovery(genKey(), fromString("pending"));
    expect(() => secretsStore.openPendingRecovery(sealed)).toThrow(/SessionLocked/);

    const accountKey = genKey();
    secretsStore.unlockWithAccountKey(accountKey.slice());

    const mine = sealPendingRecovery(accountKey, fromString("pending"));
    expect(new TextDecoder().decode(secretsStore.openPendingRecovery(mine))).toBe("pending");
    expect(() => secretsStore.openPendingRecovery(sealed)).toThrow();
  });

  it("createVault wraps a fresh vault key under the account key, and throws while locked", () => {
    expect(() => secretsStore.createVault({ name: "New" })).toThrow(/SessionLocked/);

    const accountKey = genKey();
    secretsStore.unlockWithAccountKey(accountKey.slice());
    const vault = secretsStore.createVault({ name: "New" });

    expect(vault.keyVersion).toBe(1);
    expect(unwrapVaultKey(accountKey, vault)).toHaveLength(32);
  });
});

describe("sealing records (ADR 0001 D11)", () => {
  function draftRow(data: string, overrides: { version?: number; deleted_at?: string } = {}) {
    const [encryptedData, encryptionNonce, keyVersion] = secretsStore.encryptRecord(
      { recordId: RECORD_ID, vaultId: WORK_ID },
      data,
    );
    return {
      recordId: RECORD_ID,
      vaultId: WORK_ID,
      cryptoVersion: 1,
      keyVersion,
      version: overrides.version ?? 1,
      deleted_at: overrides.deleted_at ?? null,
      encryptedData,
      encryptionNonce,
      syncState: "pending" as const,
    };
  }

  /** The row as the server stores it: the draft's seal. */
  function sealed(row: StoredRecordCiphertext) {
    return { ...row, ...secretsStore.sealRecord(row)!, syncState: "synced" as const };
  }

  it("seals a draft for its own version and state only", () => {
    unlockWithKeyring();
    const row = sealed(draftRow("secret", { version: 4 }));

    expect(new TextDecoder().decode(secretsStore.decryptRecord(row))).toBe("secret");
    expect(() => secretsStore.decryptRecord({ ...row, version: 5 })).toThrow();
    expect(() =>
      secretsStore.decryptRecord({ ...row, deleted_at: "2026-11-16T00:00:00Z" }),
    ).toThrow();
    // A sealed version doesn't open as a draft (one the server passes off as unsent).
    expect(() => secretsStore.decryptRecord({ ...row, syncState: "pending" })).toThrow();
  });

  it("redrafts a sealed head's content so a tombstone in the next slot opens", () => {
    unlockWithKeyring();
    const sealedHead = sealed(draftRow("kept", { version: 2 }));
    const tombstone = {
      ...sealedHead,
      ...secretsStore.redraftRecord(sealedHead)!,
      version: 3,
      deleted_at: "2026-11-16T00:00:00Z",
      syncState: "pending" as const,
    };

    expect(new TextDecoder().decode(secretsStore.decryptRecord(tombstone))).toBe("kept");
    expect(new TextDecoder().decode(secretsStore.decryptRecord(sealed(tombstone)))).toBe("kept");
  });

  it("tells a sealed row from one only the server claims", () => {
    unlockWithKeyring();
    const purge = {
      ...draftRow("", { version: 3, deleted_at: "2026-11-16T00:00:00Z" }),
      tombstoneKind: "purged" as const,
      encryptedData: "",
      encryptionNonce: "",
    };
    const sealedPurge = sealed(purge);

    expect(secretsStore.isSealedRow(sealedPurge)).toBe(true);
    expect(secretsStore.isSealedRow(purge)).toBe(false);
    // A purge sealed for another version, or a draft one, isn't proof.
    expect(secretsStore.isSealedRow({ ...sealedPurge, version: 4 })).toBe(false);
    const draftPurge = { ...draftRow(""), version: 3, deleted_at: "2026-11-16T00:00:00Z" };
    expect(secretsStore.isSealedRow({ ...draftPurge, tombstoneKind: "purged" })).toBe(false);
    const sealedContent = sealed({ ...draftRow("x", { version: 3 }), tombstoneKind: "purged" });
    expect(secretsStore.isSealedRow({ ...sealedContent, deleted_at: "2026-11-16T00:00:00Z" })).toBe(
      false,
    );

    // Content: only in its own slot and state, and under the key it claims.
    const live = sealed(draftRow("secret", { version: 2 }));
    expect(secretsStore.isSealedRow(live)).toBe(true);
    expect(secretsStore.isSealedRow({ ...live, version: 3 })).toBe(false);
    expect(secretsStore.isSealedRow({ ...live, deleted_at: "2026-11-16T00:00:00Z" })).toBe(false);
    expect(secretsStore.isSealedRow({ ...live, keyVersion: 7 })).toBe(false);
    expect(secretsStore.isSealedRow(draftRow("draft", { version: 2 }))).toBe(false);
  });

  it("matches a retry's stored copy with the draft it holds", () => {
    unlockWithKeyring();
    const draft = draftRow("secret", { version: 3 });
    const storedEarlier = sealed({ ...draft, version: 2 });

    expect(secretsStore.sameRecordContent(storedEarlier, draft)).toBe(true);
    expect(secretsStore.sameRecordContent(sealed(draftRow("other", { version: 2 })), draft)).toBe(
      false,
    );
    const tombstone = { ...draft, deleted_at: "2026-11-16T00:00:00Z" };
    expect(secretsStore.sameRecordContent(storedEarlier, tombstone)).toBe(false);
  });

  it("matches a sealed purge with any purge, and nothing when the draft's key isn't loaded", () => {
    unlockWithKeyring();
    const purge = {
      ...draftRow("gone", { deleted_at: "2026-11-16T00:00:00Z" }),
      tombstoneKind: "purged" as const,
    };
    const stored = sealed(draftRow("kept"));

    expect(secretsStore.sameRecordContent(sealed(purge), { ...purge, version: 2 })).toBe(true);
    expect(secretsStore.sameRecordContent(stored, { ...draftRow("kept"), keyVersion: 7 })).toBe(
      false,
    );
  });

  it("returns null for a draft that doesn't open, and throws without the vault's key", () => {
    unlockWithKeyring();
    const row = { ...draftRow("x"), encryptedData: draftRow("y").encryptedData };
    expect(secretsStore.sealRecord(row)).toBeNull();
    expect(secretsStore.redraftRecord(row)).toBeNull();
    // A tombstone's draft keeps its head's key: it needs no newer one.
    const head = sealed(draftRow("kept"));
    expect(secretsStore.redraftRecord({ ...head, vaultId: crypto.randomUUID() })).toBeNull();
    expect(secretsStore.redraftRecord(head)).toMatchObject({ keyVersion: head.keyVersion });
    expect(() => secretsStore.sealRecord({ ...row, vaultId: crypto.randomUUID() })).toThrow();
    expect(() => secretsStore.sealRecord({ ...row, keyVersion: 7 })).toThrow();
    expect(secretsStore.hasRecordKey(row)).toBe(true);
    expect(secretsStore.hasRecordKey({ ...row, keyVersion: 7 })).toBe(false);
  });

  it("seals a tombstone whose content doesn't open as empty: it was unreadable already", () => {
    unlockWithKeyring();
    const row = {
      ...draftRow("x", { deleted_at: "2026-11-16T00:00:00Z" }),
      encryptedData: draftRow("y").encryptedData,
    };
    expect(secretsStore.decryptRecord(sealed(row))).toHaveLength(0);
  });
});
