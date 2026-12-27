import type { BiometricKeyMaterial } from "@repo/crypto";
import type {
  AccountKeyMaterial,
  EncryptedRecordSchema,
  MemberVault,
  RecoveryKeySchema,
  RecoveryWrapSchema,
} from "@repo/schema";
import { toBase64 } from "@repo/util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalProfile } from "../src/schema/profile-schema";
import { secretsStore } from "../src/secrets-store";
import {
  sameVaults,
  Vault,
  VaultExistsError,
  VaultListRejectedError,
  VaultsMissingError,
} from "../src/vault";
import { installFakeSealer } from "./fake-sealer";
import { createTestDriver } from "./node-sqlite-driver";

let vault: Vault;

beforeEach(() => {
  vault = new Vault(createTestDriver());
  installFakeSealer();
});

afterEach(async () => {
  await vault.destroy();
});

function record(
  recordId: string,
  version: number,
  overrides: Partial<EncryptedRecordSchema> = {},
): EncryptedRecordSchema {
  return {
    recordId,
    vaultId: "v-personal",
    version,
    encryptedData: `data-${recordId}-${version}`,
    encryptionNonce: `nonce-${recordId}-${version}`,
    cryptoVersion: 1,
    keyVersion: 1,
    clientUpdatedAt: `2026-10-0${version}T00:00:00.000Z`,
    created_at: `2026-10-0${version}T00:00:00.000Z`,
    updated_at: `2026-10-0${version}T00:00:00.000Z`,
    deleted_at: null,
    ...overrides,
  };
}

const accountKey: AccountKeyMaterial = {
  passwordKekParams: { t: 3, m: 65536, p: 4 },
  passwordKekSalt: "salt",
  encryptedAccountKey: "enc",
  accountKeyEncryptionNonce: "nonce",
  userKeyPair: {
    keyVersion: 1,
    publicKey: toBase64(new Uint8Array(1248).fill(1)),
    encryptedPrivateKey: toBase64(new Uint8Array(80).fill(2)),
    privateKeyEncryptionNonce: toBase64(new Uint8Array(24).fill(3)),
  },
};

function vaultKey(vaultId: string, kind: MemberVault["kind"] = "shared"): MemberVault {
  return {
    vaultId,
    kind,
    role: "owner",
    keyVersion: 1,
    encryptedVaultKey: `enc-${vaultId}`,
    vaultKeyEncryptionNonce: `nonce-${vaultId}`,
    encryptedMeta: `meta-${vaultId}`,
    metaEncryptionNonce: `meta-nonce-${vaultId}`,
    previousKeys: [],
  };
}

const personal = vaultKey("v-personal", "personal");

const recoveryWrap: RecoveryWrapSchema = {
  recoveryKekSalt: toBase64(new Uint8Array(32).fill(4)),
  encryptedAccountKeyRecovery: toBase64(new Uint8Array(48).fill(5)),
  accountKeyEncryptionNonceRecovery: toBase64(new Uint8Array(24).fill(6)),
};

const biometricKey: BiometricKeyMaterial = {
  biometricEncryptedAccountKey: "bak",
  biometricNonce: "bn",
  biometricDeviceLogin: "1",
  credentialId: "cred",
  prfSalt: "prf",
};

describe("records", () => {
  it("getAllLatest returns the newest version per record with its first creation date", async () => {
    // Distinct earliest dates per record: a subquery that isn't grouped or
    // correlated per record would hand every record the global minimum.
    await vault.upsertRecords([
      record("r1", 1),
      record("r1", 2),
      record("r2", 1, { created_at: "2026-09-15T00:00:00.000Z" }),
    ]);

    const latest = (await vault.getAllLatest()).sort((a, b) =>
      a.recordId.localeCompare(b.recordId),
    );

    expect(latest.map((r) => [r.recordId, r.version, r.firstCreatedAt])).toEqual([
      ["r1", 2, "2026-10-01T00:00:00.000Z"],
      ["r2", 1, "2026-09-15T00:00:00.000Z"],
    ]);
    expect(latest.find((r) => r.recordId === "r1")).toMatchObject({
      encryptedData: "data-r1-2",
      deleted_at: null,
    });
  });

  it("getAllLatest narrows to one vault when given its id", async () => {
    await vault.upsertRecords([
      record("r1", 1),
      record("r2", 1, { vaultId: "v-work" }),
      record("r2", 2, { vaultId: "v-work" }),
    ]);

    expect((await vault.getAllLatest("v-work")).map((r) => [r.recordId, r.version])).toEqual([
      ["r2", 2],
    ]);
    expect(await vault.getAllLatest("v-other")).toEqual([]);
    expect(await vault.getAllLatest()).toHaveLength(2);
  });

  it("getAllLatest hides records whose latest version is a tombstone", async () => {
    await vault.upsertRecords([
      record("r1", 1),
      record("r1", 2, { deleted_at: "2026-10-02T00:00:00.000Z" }),
    ]);

    expect(await vault.getAllLatest()).toEqual([]);
  });

  it("re-upserting a (recordId, version) with the same ciphertext keeps one row", async () => {
    await vault.upsertRecords([record("r1", 1)]);
    await vault.upsertRecords([record("r1", 1)]);

    expect(await vault.getAllLatest()).toHaveLength(1);
  });

  it("ignores a server row that rewrites a stored version with other ciphertext", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await vault.upsertRecords([record("r1", 1)]);
    await vault.upsertRecords([record("r1", 1, { encryptedData: "rolled-back" }), record("r2", 1)]);

    const latest = await vault.getAllLatest();
    expect(latest.find((r) => r.recordId === "r1")?.encryptedData).toBe("data-r1-1");
    expect(latest.map((r) => r.recordId).sort()).toEqual(["r1", "r2"]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("ignores a server row no vault member sealed: a purge, a tombstone or newer content", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await vault.upsertRecords([record("r1", 1), record("r2", 1), record("r3", 1)]);
    vi.spyOn(secretsStore, "isSealedRow").mockReturnValue(false);
    await vault.upsertRecords([
      record("r1", 2, { deleted_at: "2026-10-02T00:00:00.000Z", tombstoneKind: "purged" }),
      // An old ciphertext served as a newer tombstone, or as a newer version.
      record("r2", 2, { deleted_at: "2026-10-02T00:00:00.000Z", encryptedData: "data-r2-1" }),
      record("r3", 2, { encryptedData: "data-r3-1" }),
    ]);

    for (const id of ["r1", "r2", "r3"]) {
      expect((await vault.getRecordHistory(id)).map((r) => r.version)).toEqual([1]);
    }
    expect(warn).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });

  it("upserts inputs larger than one statement chunk", async () => {
    const many = Array.from({ length: 1201 }, (_, i) => record(`r${i}`, 1));

    await vault.upsertRecords(many);

    expect(await vault.getAllLatest()).toHaveLength(1201);
  });

  it("an upsert that fails part-way writes nothing", async () => {
    const many = Array.from({ length: 600 }, (_, i) => record(`r${i}`, 1));
    // Second chunk violates NOT NULL.
    many[550] = record("bad", 1, { encryptedData: null as unknown as string });

    await expect(vault.upsertRecords(many)).rejects.toThrow();

    expect(await vault.getAllLatest()).toEqual([]);
  });

  it("getByRecordId returns the latest version, even a tombstone", async () => {
    await vault.upsertRecords([
      record("r1", 1),
      record("r1", 2, { deleted_at: "2026-10-02T00:00:00.000Z" }),
      // Earlier than any r1 version: must not leak into r1's firstCreatedAt.
      record("r2", 1, { created_at: "2026-09-15T00:00:00.000Z" }),
    ]);

    expect(await vault.getByRecordId("r1")).toMatchObject({
      recordId: "r1",
      version: 2,
      deleted_at: "2026-10-02T00:00:00.000Z",
      firstCreatedAt: "2026-10-01T00:00:00.000Z",
    });
    expect(await vault.getByRecordId("missing")).toBeUndefined();
  });
});

describe("key material", () => {
  it("round-trips the account key material, including the Argon2 params, and the vault keys", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal, vaultKey("v-work")]);

    expect(await vault.getAccountKeyMaterial()).toEqual(accountKey);
    expect((await vault.getVaults()).sort((a, b) => a.vaultId.localeCompare(b.vaultId))).toEqual([
      personal,
      vaultKey("v-work"),
    ]);
  });

  it("returns null until the account key material is complete", async () => {
    expect(await vault.getAccountKeyMaterial()).toBeNull();

    await vault.setBiometricKeyMaterial(biometricKey);

    expect(await vault.getAccountKeyMaterial()).toBeNull();
  });

  it.each([
    ["isn't JSON", "{not json"],
    ["fails the schema", JSON.stringify({ keyVersion: 1, publicKey: "short" })],
  ])("treats a cached keypair that %s as no key material", async (_label, stored) => {
    await vault.setAccountKeyMaterial(
      { ...accountKey, userKeyPair: stored as unknown as AccountKeyMaterial["userKeyPair"] },
      [personal],
    );

    expect(await vault.getAccountKeyMaterial()).toBeNull();
  });

  it.each([
    ["memory", { t: 3, m: 64 * 1024 * 1024, p: 4 }],
    ["iterations", { t: 1_000_000, m: 65536, p: 4 }],
  ])("treats cached KEK params with out-of-bounds %s as no key material", async (_l, params) => {
    await vault.setAccountKeyMaterial({ ...accountKey, passwordKekParams: params }, [personal]);

    expect(await vault.getAccountKeyMaterial()).toBeNull();
  });

  it("a second set overwrites the account key and updates the vaults it lists", async () => {
    const left = vaultKey("v-left");
    await vault.setAccountKeyMaterial(accountKey, [personal, left]);
    const renamed = { ...personal, encryptedMeta: "renamed" };
    await vault.setAccountKeyMaterial({ ...accountKey, encryptedAccountKey: "rekeyed" }, [renamed]);

    expect(await vault.getAccountKeyMaterial()).toEqual({
      ...accountKey,
      encryptedAccountKey: "rekeyed",
    });
    // Dropping `left` is the next sync's call, behind its loss check.
    expect(await vault.getVaults()).toEqual(expect.arrayContaining([renamed, left]));
  });

  it("writes nothing when the vault key list is invalid", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal]);

    // Duplicate vaultId violates the primary key, after the account key was upserted.
    await expect(
      vault.setAccountKeyMaterial({ ...accountKey, encryptedAccountKey: "half" }, [
        personal,
        personal,
      ]),
    ).rejects.toThrow();

    expect(await vault.getAccountKeyMaterial()).toEqual(accountKey);
    expect(await vault.getVaults()).toEqual([personal]);
  });

  it("clears biometric material without touching the account key", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal]);
    await vault.setBiometricKeyMaterial(biometricKey);
    expect(await vault.getBiometricKeyMaterial()).toEqual(biometricKey);

    await vault.clearBiometricKeyMaterial();

    expect(await vault.getBiometricKeyMaterial()).toBeNull();
    expect(await vault.getAccountKeyMaterial()).toEqual(accountKey);
  });
});

describe("profile", () => {
  const linked: LocalProfile = {
    profileId: "p-1",
    mode: "linked",
    email: "a@b.c",
    userId: "u-1",
  };

  it("is null until set, then round-trips with the key material", async () => {
    expect(await vault.getProfile()).toBeNull();

    await vault.setAccountKeyMaterial(accountKey, [personal], { profile: linked, recoveryWrap });

    expect(await vault.getProfile()).toEqual(linked);
    expect(await vault.getAccountKeyMaterial()).toEqual(accountKey);
  });

  it("round-trips a local profile without email or userId", async () => {
    const local: LocalProfile = { profileId: "p-2", mode: "local", email: null, userId: null };
    await vault.setAccountKeyMaterial(accountKey, [personal], { profile: local });

    expect(await vault.getProfile()).toEqual(local);
  });

  it("keeps the profile when the key material is set without one", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal], { profile: linked, recoveryWrap });
    await vault.setAccountKeyMaterial({ ...accountKey, encryptedAccountKey: "rekeyed" }, [
      personal,
    ]);

    expect(await vault.getProfile()).toEqual(linked);
  });

  it("replaces the profile: there is only ever one", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal], { profile: linked, recoveryWrap });
    const other: LocalProfile = { ...linked, profileId: "p-3", userId: "u-2" };
    await vault.setAccountKeyMaterial(accountKey, [personal], { profile: other, recoveryWrap });

    expect(await vault.getProfile()).toEqual(other);
  });

  it("refuses a linked profile without a recovery wrap, writing nothing", async () => {
    await expect(
      vault.setAccountKeyMaterial(accountKey, [personal], { profile: linked }),
    ).rejects.toThrow(/recovery wrap/);

    expect(await vault.getProfile()).toBeNull();
    expect(await vault.getAccountKeyMaterial()).toBeNull();
    expect(await vault.getVaults()).toEqual([]);
  });

  it("writes no profile when the rest of the write fails", async () => {
    await expect(
      vault.setAccountKeyMaterial(accountKey, [personal, personal], {
        profile: linked,
        recoveryWrap,
      }),
    ).rejects.toThrow();

    expect(await vault.getProfile()).toBeNull();
  });
});

describe("createLocalVault", () => {
  const local = { profileId: "p-local", mode: "local", email: null, userId: null } as const;
  const recovery: RecoveryKeySchema = {
    recoveryKekSalt: toBase64(new Uint8Array(32).fill(4)),
    encryptedAccountKeyRecovery: toBase64(new Uint8Array(48).fill(5)),
    accountKeyEncryptionNonceRecovery: toBase64(new Uint8Array(24).fill(6)),
    recoveryVerifier: toBase64(new Uint8Array(32).fill(7)),
  };

  it("stores the profile, both account key wraps and the personal vault", async () => {
    await vault.createLocalVault(accountKey, recovery, [personal], local);

    expect(await vault.getProfile()).toEqual(local);
    expect(await vault.getAccountKeyMaterial()).toEqual(accountKey);
    expect(await vault.getRecoveryKeyMaterial()).toEqual(recovery);
    expect(await vault.getVaults()).toEqual([personal]);
  });

  it("never replaces a vault already on the device", async () => {
    const linked: LocalProfile = { profileId: "p-1", mode: "linked", email: "a@b.c", userId: "u" };
    await vault.setAccountKeyMaterial(accountKey, [personal], { profile: linked, recoveryWrap });

    await expect(
      vault.createLocalVault(
        { ...accountKey, encryptedAccountKey: "other" },
        recovery,
        [vaultKey("v-new", "personal")],
        local,
      ),
    ).rejects.toThrow(/already holds a vault/);

    expect(await vault.getProfile()).toEqual(linked);
    expect(await vault.getAccountKeyMaterial()).toEqual(accountKey);
    expect(await vault.getRecoveryKeyMaterial()).toBeNull();
    expect(await vault.getVaults()).toEqual([personal]);
  });

  it("counts leftovers as a vault: records, or a malformed profile row", async () => {
    await vault.upsertRecords([record("r1", 1)]);
    await expect(vault.createLocalVault(accountKey, recovery, [personal], local)).rejects.toThrow(
      VaultExistsError,
    );

    const driver = createTestDriver();
    const other = new Vault(driver);
    try {
      await other.getProfile(); // migrated
      // A linked row without email reads as no profile, but it is still there.
      await driver.query(
        "INSERT INTO profile (profileId, mode, email, userId) VALUES ('p', 'linked', NULL, NULL)",
        [],
        "run",
      );
      expect(await other.getProfile()).toBeNull();
      await expect(other.createLocalVault(accountKey, recovery, [personal], local)).rejects.toThrow(
        VaultExistsError,
      );
    } finally {
      await other.destroy();
    }
  });

  it("ignores a leftover biometric enrollment: it opens nothing on its own", async () => {
    await vault.setBiometricKeyMaterial(biometricKey);

    await vault.createLocalVault(accountKey, recovery, [personal], local);

    expect(await vault.getProfile()).toEqual(local);
  });

  it("refuses malformed recovery material without writing anything", async () => {
    await expect(
      vault.createLocalVault(accountKey, { ...recovery, recoveryVerifier: "x" }, [personal], local),
    ).rejects.toThrow();

    expect(await vault.getProfile()).toBeNull();
    expect(await vault.getAccountKeyMaterial()).toBeNull();
  });

  it("linking keeps the data and swaps the local recovery key for the login's wrap", async () => {
    await vault.createLocalVault(accountKey, recovery, [personal], local);
    await vault.writeLocalChanges([
      {
        kind: "create",
        recordId: "r1",
        vaultId: personal.vaultId,
        encryptedData: "data",
        encryptionNonce: "nonce",
        cryptoVersion: 1,
        keyVersion: 1,
        clientUpdatedAt: "2026-10-08T00:00:00.000Z",
      },
    ]);
    const linked: LocalProfile = { ...local, mode: "linked", email: "a@b.c", userId: "u-1" };

    await vault.setAccountKeyMaterial(accountKey, [personal], { profile: linked, recoveryWrap });

    expect(await vault.getProfile()).toEqual(linked);
    expect(await vault.getRecoveryKeyMaterial()).toBeNull();
    expect(await vault.getRecoveryWrap()).toEqual(recoveryWrap);
    expect(await vault.getAccountKeyMaterial()).toEqual(accountKey);
    // Still queued: the first sync uploads it.
    expect(await vault.countPendingChanges()).toBe(1);
  });

  it("replaces both account key wraps of a local vault at once (local recovery)", async () => {
    await vault.createLocalVault(accountKey, recovery, [personal], local);
    const nextMaterial = {
      ...accountKey,
      encryptedAccountKey: toBase64(new Uint8Array(48).fill(8)),
    };
    const nextRecovery = { ...recovery, recoveryVerifier: toBase64(new Uint8Array(32).fill(9)) };

    await vault.setLocalKeyMaterial(nextMaterial, nextRecovery);

    expect(await vault.getAccountKeyMaterial()).toEqual(nextMaterial);
    expect(await vault.getRecoveryKeyMaterial()).toEqual(nextRecovery);
    expect(await vault.getVaults()).toEqual([personal]);
  });

  it("never replaces a linked vault's key wraps locally", async () => {
    const linked: LocalProfile = { profileId: "p-1", mode: "linked", email: "a@b.c", userId: "u" };
    await vault.setAccountKeyMaterial(accountKey, [personal], { profile: linked, recoveryWrap });

    await expect(
      vault.setLocalKeyMaterial({ ...accountKey, encryptedAccountKey: "other" }, recovery),
    ).rejects.toThrow(/Not a local vault/);

    expect(await vault.getAccountKeyMaterial()).toEqual(accountKey);
    expect(await vault.getRecoveryKeyMaterial()).toBeNull();
  });

  it("writes neither wrap when one is malformed", async () => {
    await vault.createLocalVault(accountKey, recovery, [personal], local);
    const nextMaterial = {
      ...accountKey,
      encryptedAccountKey: toBase64(new Uint8Array(48).fill(8)),
    };

    await expect(
      vault.setLocalKeyMaterial(nextMaterial, { ...recovery, recoveryVerifier: "x" }),
    ).rejects.toThrow();

    expect(await vault.getAccountKeyMaterial()).toEqual(accountKey);
    expect(await vault.getRecoveryKeyMaterial()).toEqual(recovery);
  });

  it("is gone after clear()", async () => {
    await vault.createLocalVault(accountKey, recovery, [personal], local);
    await vault.clear();

    expect(await vault.getRecoveryKeyMaterial()).toBeNull();
    expect(await vault.getProfile()).toBeNull();
  });
});

describe("linked profile recovery", () => {
  const linked: LocalProfile = { profileId: "p-1", mode: "linked", email: "a@b.c", userId: "u" };
  const wrap = recoveryWrap;
  const nextWrap = { ...wrap, recoveryKekSalt: toBase64(new Uint8Array(32).fill(1)) };
  const pending = {
    ciphertext: toBase64(new Uint8Array(80).fill(2)),
    nonce: toBase64(new Uint8Array(24).fill(3)),
  };
  const nextMaterial = { ...accountKey, encryptedAccountKey: toBase64(new Uint8Array(48).fill(8)) };

  it("caches a login's recovery wrap, without a verifier", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal], {
      profile: linked,
      recoveryWrap: wrap,
    });

    expect(await vault.getRecoveryWrap()).toEqual(wrap);
    expect(await vault.getRecoveryKeyMaterial()).toBeNull();
  });

  it("stores an offline reset's wraps and pending recovery together", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal], {
      profile: linked,
      recoveryWrap: wrap,
    });

    await vault.setLinkedRecovery(nextMaterial, nextWrap, pending);

    expect(await vault.getAccountKeyMaterial()).toEqual(nextMaterial);
    expect(await vault.getRecoveryWrap()).toEqual(nextWrap);
    expect(await vault.getPendingRecovery()).toEqual(pending);
  });

  it("drops the pending recovery when a login brings the server's key set", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal], { profile: linked, recoveryWrap });
    await vault.setLinkedRecovery(nextMaterial, nextWrap, pending);

    await vault.setAccountKeyMaterial(accountKey, [personal], { recoveryWrap: wrap });

    expect(await vault.getPendingRecovery()).toBeNull();
    expect(await vault.getRecoveryWrap()).toEqual(wrap);
  });

  it("refuses a login without a recovery wrap, keeping the cached one", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal], {
      profile: linked,
      recoveryWrap: wrap,
    });

    await expect(
      // @ts-expect-error -- every login carries the recovery wrap (ADR 0001 D10, amended 2026-11-22).
      vault.setAccountKeyMaterial(accountKey, [personal], { recoveryWrap: null }),
    ).rejects.toThrow();

    expect(await vault.getRecoveryWrap()).toEqual(wrap);
  });

  it("keeps the pending recovery through a rekey", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal], { profile: linked, recoveryWrap });
    await vault.setLinkedRecovery(nextMaterial, nextWrap, pending);

    await vault.setAccountKeyMaterial(nextMaterial, [personal]);

    expect(await vault.getPendingRecovery()).toEqual(pending);
  });

  it("never stores a pending recovery for a local vault", async () => {
    await vault.createLocalVault(
      accountKey,
      { ...wrap, recoveryVerifier: toBase64(new Uint8Array(32).fill(7)) },
      [personal],
      { profileId: "p-local", mode: "local", email: null, userId: null },
    );

    await expect(vault.setLinkedRecovery(nextMaterial, nextWrap, pending)).rejects.toThrow(
      /Not a linked vault/,
    );
    expect(await vault.getPendingRecovery()).toBeNull();
    expect(await vault.getAccountKeyMaterial()).toEqual(accountKey);
  });

  it("clears the pending recovery once the server took it", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal], { profile: linked, recoveryWrap });
    await vault.setLinkedRecovery(nextMaterial, nextWrap, pending);

    await vault.clearPendingRecovery();

    expect(await vault.getPendingRecovery()).toBeNull();
    expect(await vault.getAccountKeyMaterial()).toEqual(nextMaterial);
  });
});

describe("applySync", () => {
  const work = vaultKey("v-work");
  const T1 = "2026-10-01T00:00:00.000Z";
  const T2 = "2026-10-02T00:00:00.000Z";

  it("stores records, the vault list and one cursor per vault", async () => {
    const changed = await vault.applySync({
      records: [record("r1", 1), record("r2", 1, { vaultId: "v-work" })],
      vaults: [personal, work],
      cursors: { "v-personal": 4, "v-work": 1 },
      serverTimestamp: T1,
    });

    expect(changed).toBe(true);
    expect((await vault.getAllLatest()).map((r) => r.recordId).sort()).toEqual(["r1", "r2"]);
    expect(await vault.getSyncCursors()).toEqual({ "v-personal": 4, "v-work": 1 });
  });

  it("reports an unchanged vault list and advances the cursors", async () => {
    await vault.applySync({
      records: [],
      vaults: [personal, work],
      cursors: { "v-personal": 1, "v-work": 1 },
      serverTimestamp: T1,
    });

    const changed = await vault.applySync({
      records: [],
      vaults: [work, personal],
      cursors: { "v-personal": 7, "v-work": 1 },
      serverTimestamp: T2,
    });

    expect(changed).toBe(false);
    expect(await vault.getSyncCursors()).toEqual({ "v-personal": 7, "v-work": 1 });
  });

  it("reports a renamed (re-encrypted metadata) vault as a change", async () => {
    await vault.applySync({
      records: [],
      vaults: [personal, work],
      cursors: {},
      serverTimestamp: T1,
    });

    const renamed = { ...work, encryptedMeta: "renamed" };
    expect(
      await vault.applySync({
        records: [],
        vaults: [personal, renamed],
        cursors: {},
        serverTimestamp: T2,
      }),
    ).toBe(true);
    expect(await vault.getVaults()).toContainEqual(renamed);
  });

  it("drops a vault the user lost, with its records and cursor", async () => {
    await vault.applySync({
      records: [record("r1", 1), record("r2", 1, { vaultId: "v-work" })],
      vaults: [personal, work],
      cursors: { "v-personal": 1, "v-work": 1 },
      serverTimestamp: T1,
    });

    await vault.applySync({
      records: [],
      vaults: [personal],
      cursors: { "v-personal": 2 },
      serverTimestamp: T2,
    });

    expect((await vault.getAllLatest()).map((r) => r.recordId)).toEqual(["r1"]);
    expect(await vault.getVaults()).toEqual([personal]);
    expect(await vault.getSyncCursors()).toEqual({ "v-personal": 2 });
  });

  it("ignores records and cursors of vaults outside the list", async () => {
    await vault.applySync({
      records: [record("r1", 1), record("r2", 1, { vaultId: "v-gone" })],
      vaults: [personal],
      cursors: { "v-personal": 1, "v-gone": 1 },
      serverTimestamp: T1,
    });

    expect((await vault.getAllLatest()).map((r) => r.recordId)).toEqual(["r1"]);
    expect(await vault.getSyncCursors()).toEqual({ "v-personal": 1 });
  });

  it("skips a stored cursor that isn't a seq", async () => {
    const driver = createTestDriver();
    const store = new Vault(driver);
    await store.getSyncCursors(); // migrated
    const put = (key: string, value: string) =>
      driver.query("INSERT INTO sync_meta (key, value) VALUES (?, ?)", [key, value], "run");
    await put("pullSeq:v-personal", "3");
    await put("pullSeq:v-work", "garbage");

    // The broken cursor isn't sent; that vault is pulled in full.
    expect(await store.getSyncCursors()).toEqual({ "v-personal": 3 });

    await store.applySync({
      records: [],
      vaults: [personal, work],
      cursors: { "v-personal": 3, "v-work": 2 },
      serverTimestamp: T2,
    });
    expect(await store.getSyncCursors()).toEqual({ "v-personal": 3, "v-work": 2 });
    await store.destroy();
  });
});

describe("vault list continuity", () => {
  const work = vaultKey("v-work");
  const team = vaultKey("v-team");
  const T1 = "2026-10-01T00:00:00.000Z";
  const sync = (vaults: MemberVault[], allowVaultLoss?: string[]) =>
    vault.applySync({ records: [], vaults, cursors: {}, serverTimestamp: T1 }, undefined, {
      allowVaultLoss,
    });

  beforeEach(async () => {
    await vault.applySync({
      records: [record("r1", 1), record("r2", 1, { vaultId: "v-work" })],
      vaults: [personal, work, team],
      cursors: { "v-personal": 1, "v-work": 1 },
      serverTimestamp: T1,
    });
  });

  it("refuses a lowered key version, even after the vault was dropped and listed again", async () => {
    const rotated = { ...work, keyVersion: 2 };
    await vault.saveVault(rotated);

    await expect(sync([personal, work, team])).rejects.toThrow(VaultListRejectedError);
    expect(await vault.getVaults()).toContainEqual(rotated);

    await sync([personal, team]);
    await expect(sync([personal, work, team])).rejects.toThrow(VaultListRejectedError);
    await sync([personal, rotated, team]);
  });

  it("refuses a list that relabels a shared vault as personal, or omits the personal vault", async () => {
    await expect(
      sync([{ ...personal, kind: "shared" }, { ...work, kind: "personal" }, team]),
    ).rejects.toThrow(VaultListRejectedError);
    await expect(sync([work, team])).rejects.toThrow(VaultListRejectedError);
    await expect(sync([])).rejects.toThrow(VaultListRejectedError);

    expect(await vault.getVaults()).toHaveLength(3);
    expect((await vault.getAllLatest()).map((r) => r.recordId).sort()).toEqual(["r1", "r2"]);
  });

  it("keeps the personal vault on a login's list too", async () => {
    await expect(
      vault.setAccountKeyMaterial(accountKey, [vaultKey("v-other", "personal")]),
    ).rejects.toThrow(VaultListRejectedError);
    expect(await vault.getVaults()).toHaveLength(3);
  });

  it("drops several vaults at once only once the user confirmed each", async () => {
    const missing = sync([personal]);
    await expect(missing).rejects.toThrow(VaultsMissingError);
    await expect(missing).rejects.toMatchObject({ vaultIds: ["v-work", "v-team"] });
    expect(await vault.getVaults()).toHaveLength(3);
    expect(await vault.getSyncCursors()).toEqual({ "v-personal": 1, "v-work": 1 });

    await expect(sync([personal], ["v-work"])).rejects.toThrow(VaultsMissingError);
    await sync([personal], ["v-work", "v-team"]);
    expect(await vault.getVaults()).toEqual([personal]);
  });

  it("leaves a login's list no way around the loss check, and keeps the list without one", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal]);
    expect(await vault.getVaults()).toHaveLength(3);
    await expect(sync([personal])).rejects.toThrow(VaultsMissingError);

    await vault.setAccountKeyMaterial(accountKey, null);
    expect(await vault.getVaults()).toHaveLength(3);
  });

  it("keeps the floor of a vault cached before the device remembered vaults", async () => {
    const driver = createTestDriver();
    const upgraded = new Vault(driver);
    await upgraded.saveVault(personal);
    await upgraded.saveVault({ ...work, keyVersion: 3 });
    await driver.query("DELETE FROM known_vaults", [], "run");
    const pull = (vaults: MemberVault[]) =>
      upgraded.applySync({ records: [], vaults, cursors: {}, serverTimestamp: T1 });

    await pull([personal]);
    await expect(pull([personal, work])).rejects.toThrow(VaultListRejectedError);
    await upgraded.destroy();
  });

  it("checks a list without applying it", async () => {
    await expect(vault.checkVaultList([personal])).rejects.toThrow(VaultsMissingError);
    await expect(vault.checkVaultList([personal, work])).resolves.toBeUndefined();
    expect(await vault.getVaults()).toHaveLength(3);
  });
});

describe("clear", () => {
  it("removes records, profile, key material, vault keys and sync state", async () => {
    await vault.upsertRecords([record("r1", 1)]);
    await vault.setAccountKeyMaterial(accountKey, [personal], {
      profile: { profileId: "p-1", mode: "linked", email: "a@b.c", userId: "u-1" },
      recoveryWrap,
    });
    await vault.setBiometricKeyMaterial(biometricKey);
    await vault.applySync({
      records: [],
      vaults: [personal],
      cursors: {},
      serverTimestamp: "2026-10-01T00:00:00.000Z",
    });

    await vault.clear();

    expect(await vault.getAllLatest()).toEqual([]);
    expect(await vault.getProfile()).toBeNull();
    expect(await vault.getAccountKeyMaterial()).toBeNull();
    expect(await vault.getVaults()).toEqual([]);
    expect(await vault.getBiometricKeyMaterial()).toBeNull();
    expect(await vault.getSyncCursors()).toEqual({});
  });
});

describe("vaults on the device", () => {
  const work = vaultKey("v-work");

  function create(recordId: string, vaultId: string) {
    return {
      kind: "create" as const,
      recordId,
      vaultId,
      encryptedData: "data",
      encryptionNonce: "nonce",
      cryptoVersion: 1,
      keyVersion: 1,
      clientUpdatedAt: "2026-10-08T00:00:00.000Z",
    };
  }

  it("adds a vault next to the others and replaces its row on a second save", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal]);
    await vault.saveVault(work);
    await vault.saveVault({ ...work, role: "read" });

    expect(await vault.getVaults()).toEqual([personal, { ...work, role: "read" }]);
  });

  it("replaces a vault's metadata, and throws for a vault that isn't here", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal, work]);
    await vault.setVaultMeta(work.vaultId, { encryptedMeta: "m2", metaEncryptionNonce: "n2" });

    const [, saved] = await vault.getVaults();
    expect(saved).toMatchObject({ encryptedMeta: "m2", metaEncryptionNonce: "n2" });
    await expect(
      vault.setVaultMeta("v-none", { encryptedMeta: "m", metaEncryptionNonce: "n" }),
    ).rejects.toThrow();
  });

  it("removes a vault with its records, unsent changes and cursor, and nothing else", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal, work]);
    await vault.writeLocalChanges([create("r-work", work.vaultId), create("r-mine", "v-personal")]);
    await vault.applySync({
      records: [],
      vaults: [personal, work],
      cursors: { [work.vaultId]: 3, "v-personal": 2 },
      serverTimestamp: "2026-10-08T00:00:00.000Z",
    });

    await vault.removeVault(work.vaultId);

    expect(await vault.getVaults()).toEqual([personal]);
    expect((await vault.getAllLatest()).map((r) => r.recordId)).toEqual(["r-mine"]);
    expect((await vault.getPendingChanges()).map((c) => c.record.recordId)).toEqual(["r-mine"]);
    expect(await vault.getSyncCursors()).toEqual({ "v-personal": 2 });
  });

  it("never removes the personal vault", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal]);
    await expect(vault.removeVault(personal.vaultId)).rejects.toThrow();
    expect(await vault.getVaults()).toEqual([personal]);
  });
});

describe("vault key rotation", () => {
  const link = {
    keyVersion: 1,
    encryptedVaultKey: "prev-enc",
    vaultKeyEncryptionNonce: "prev-nonce",
  };
  const rotated: MemberVault = {
    ...personal,
    keyVersion: 2,
    encryptedVaultKey: "enc-2",
    previousKeys: [link],
  };

  function put(recordId: string, keyVersion: number, kind: "create" | "update" = "create") {
    return {
      kind,
      recordId,
      vaultId: personal.vaultId,
      encryptedData: `data-${keyVersion}`,
      encryptionNonce: "nonce",
      cryptoVersion: 1,
      keyVersion,
      clientUpdatedAt: "2026-10-10T00:00:00.000Z",
    };
  }

  it("keeps a vault's earlier keys with it, and tells a changed chain apart", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal]);
    await vault.saveVault(rotated);

    expect(await vault.getVaults()).toEqual([rotated]);
    expect(sameVaults([rotated], [{ ...rotated, previousKeys: [{ ...link }] }])).toBe(true);
    expect(sameVaults([rotated], [{ ...rotated, previousKeys: [] }])).toBe(false);
  });

  it("finds pending content under an old key and swaps in its re-encryption", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal]);
    await vault.writeLocalChanges([put("r1", 1), put("r2", 1)]);
    await vault.writeLocalChanges([
      { kind: "delete", recordId: "r2", clientUpdatedAt: "2026-10-10T00:00:00.000Z" },
    ]);
    expect(await vault.getPendingUnderOldKeys()).toEqual([]);

    await vault.saveVault(rotated);
    const stale = await vault.getPendingUnderOldKeys();
    // A tombstone sends no ciphertext: it stays as it is.
    expect(stale.map((r) => [r.recordId, r.version])).toEqual([
      ["r1", 1],
      ["r2", 1],
    ]);

    await vault.replacePendingCiphertexts([
      {
        recordId: "r1",
        version: 1,
        fromKeyVersion: 1,
        encryptedData: "new",
        encryptionNonce: "n2",
        cryptoVersion: 1,
        keyVersion: 2,
      },
      // Changed meanwhile (not under key 1 any more): left alone.
      {
        recordId: "r2",
        version: 1,
        fromKeyVersion: 2,
        encryptedData: "x",
        encryptionNonce: "x",
        cryptoVersion: 1,
        keyVersion: 2,
      },
    ]);

    expect(await vault.getByRecordId("r1")).toMatchObject({ encryptedData: "new", keyVersion: 2 });
    expect((await vault.getPendingUnderOldKeys()).map((r) => r.recordId)).toEqual(["r2"]);
  });

  it("never swaps the ciphertext of a version the server has", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal]);
    const [row] = await vault.writeLocalChanges([put("r1", 1)]);
    const [change] = await vault.getPendingChanges();
    await vault.ackPendingChange(change!.changeId, null);

    await vault.replacePendingCiphertexts([
      {
        recordId: "r1",
        version: 1,
        fromKeyVersion: 1,
        encryptedData: "new",
        encryptionNonce: "n",
        cryptoVersion: 1,
        keyVersion: 2,
      },
    ]);

    expect(await vault.getByRecordId("r1")).toMatchObject({
      encryptedData: row!.encryptedData,
      keyVersion: 1,
    });
  });

  it("writes a re-encrypted version only on top of the head it was read from", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal]);
    await vault.writeLocalChanges([put("r1", 1), put("r2", 1), put("r3", 1)]);
    await vault.writeLocalChanges([put("r2", 2, "update")]); // edited meanwhile
    await vault.writeLocalChanges([
      { kind: "delete", recordId: "r3", clientUpdatedAt: "2026-10-10T00:00:00.000Z" },
    ]);

    const rekeyed = (recordId: string) => {
      const { kind: _kind, ...ciphertext } = put(recordId, 2);
      return { ...ciphertext, encryptedData: `rekeyed-${recordId}`, headVersion: 1 };
    };
    const written = await vault.writeReencryptedVersions(["r1", "r2", "r3"].map(rekeyed));

    expect(written).toBe(1);
    expect(await vault.getByRecordId("r1")).toMatchObject({
      version: 2,
      encryptedData: "rekeyed-r1",
      keyVersion: 2,
    });
    expect(await vault.getByRecordId("r2")).toMatchObject({ version: 2, encryptedData: "data-2" });
    expect(await vault.getByRecordId("r3")).toMatchObject({
      version: 2,
      deleted_at: expect.any(String),
    });
  });

  it("remembers a started rotation until cleared, or its vault is dropped", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal, vaultKey("v-work")]);
    await vault.setRekeyTarget("v-personal", 2);
    await vault.setRekeyTarget("v-work", 3);

    // A later rotation started meanwhile stays.
    await vault.clearRekeyTarget("v-personal", 1);
    expect(await vault.getRekeyTargets()).toEqual({ "v-personal": 2, "v-work": 3 });

    await vault.clearRekeyTarget("v-personal", 2);
    await vault.removeVault("v-work");
    expect(await vault.getRekeyTargets()).toEqual({});
  });
});

describe("vaults revoked with unsent changes (ADR 0001 D7)", () => {
  const work = vaultKey("v-work");
  const T1 = "2026-10-01T00:00:00.000Z";

  function change(kind: "create" | "update", recordId: string, data: string) {
    return {
      kind,
      recordId,
      vaultId: work.vaultId,
      encryptedData: data,
      encryptionNonce: "nonce",
      cryptoVersion: 1,
      keyVersion: 1,
      clientUpdatedAt: "2026-10-08T00:00:00.000Z",
    };
  }

  async function lose(vaultIds: string[] = []) {
    await vault.applySync({
      records: [],
      vaults: [personal, ...vaultIds.map((id) => vaultKey(id))],
      cursors: {},
      serverTimestamp: "2026-10-09T00:00:00.000Z",
    });
  }

  beforeEach(async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal]);
    await vault.applySync({
      records: [record("r-synced", 1, { vaultId: work.vaultId })],
      vaults: [personal, work],
      cursors: { [work.vaultId]: 1 },
      serverTimestamp: T1,
    });
  });

  it("a login's list leaving the vault out keeps it for the next sync, which keeps its unsent changes aside", async () => {
    await vault.writeLocalChanges([change("update", "r-synced", "edited")]);

    await vault.setAccountKeyMaterial(accountKey, [personal]);
    expect(await vault.getPendingChanges()).toHaveLength(1);
    await lose();

    const revoked = await vault.getRevokedVaults();
    expect(revoked.map((r) => r.vault)).toEqual([work]);
    expect(revoked[0]?.records.map((r) => r.recordId)).toEqual(["r-synced"]);
  });

  it("keeps the latest unsent version of each record next to the vault's row", async () => {
    await vault.writeLocalChanges([
      change("create", "r-new", "v1"),
      change("update", "r-synced", "edited"),
    ]);
    await vault.writeLocalChanges([change("update", "r-new", "v2")]);

    await lose();

    // Gone from the vault list, the records, the outbox and the cursors.
    expect(await vault.getVaults()).toEqual([personal]);
    expect(await vault.getAllLatest()).toEqual([]);
    expect(await vault.getPendingChanges()).toEqual([]);
    expect(await vault.getSyncCursors()).toEqual({});
    // Kept aside for rescue.
    const [revoked, ...rest] = await vault.getRevokedVaults();
    expect(rest).toEqual([]);
    expect(revoked?.vault).toEqual(work);
    expect(
      revoked?.records
        .map((r) => [r.recordId, r.encryptedData])
        .sort(([a], [b]) => a!.localeCompare(b!)),
    ).toEqual([
      ["r-new", "v2"],
      ["r-synced", "edited"],
    ]);
  });

  it("keeps nothing for a vault without unsent edits, or whose unsent change is a delete", async () => {
    await vault.writeLocalChanges([
      { kind: "delete", recordId: "r-synced", clientUpdatedAt: "2026-10-08T00:00:00.000Z" },
    ]);

    await lose();

    expect(await vault.getRevokedVaults()).toEqual([]);
  });

  it("discarding drops the kept vault and its records", async () => {
    await vault.writeLocalChanges([change("create", "r-new", "v1")]);
    await lose();

    await vault.discardRevokedVault(work.vaultId);

    expect(await vault.getRevokedVaults()).toEqual([]);
  });

  it("a deliberate removal keeps nothing; leaving (keepUnsent) keeps the unsent edits", async () => {
    await vault.writeLocalChanges([change("create", "r-new", "v1")]);
    await vault.removeVault(work.vaultId);
    expect(await vault.getRevokedVaults()).toEqual([]);

    await vault.saveVault(work);
    await vault.writeLocalChanges([change("create", "r-other", "v1")]);
    await vault.removeVault(work.vaultId, { keepUnsent: true });
    expect((await vault.getRevokedVaults())[0]?.records.map((r) => r.recordId)).toEqual([
      "r-other",
    ]);
  });

  it("rescues in one transaction: the copies are written and the kept vault dropped together", async () => {
    await vault.writeLocalChanges([change("create", "r-new", "v1")]);
    await lose();
    const copy = { ...change("create", "r-copy", "copied"), vaultId: personal.vaultId };

    // A copy that can't be written (a record id already there) leaves everything as it was.
    await expect(vault.rescueRevokedVault(work.vaultId, [copy, { ...copy }])).rejects.toThrow();
    expect(await vault.getRevokedVaults()).toHaveLength(1);
    expect(await vault.getAllLatest()).toEqual([]);

    await vault.rescueRevokedVault(work.vaultId, [copy]);
    expect(await vault.getRevokedVaults()).toEqual([]);
    expect((await vault.getAllLatest()).map((r) => r.recordId)).toEqual(["r-copy"]);
  });
});

describe("peer keys", () => {
  it("notes members this device removed, per vault, until they're invited again", async () => {
    await vault.markPeerRemoved("v-work", "u-alice");

    expect(await vault.isPeerRemoved("v-work", "u-alice")).toBe(true);
    expect(await vault.isPeerRemoved("v-other", "u-alice")).toBe(false);
    await vault.markPeerRemoved("v-work", "u-alice", false);
    expect(await vault.isPeerRemoved("v-work", "u-alice")).toBe(false);
  });

  it("pins a user's public key and reads it back", async () => {
    const key = { keyVersion: 1, publicKey: toBase64(new Uint8Array(1248).fill(7)) };
    expect(await vault.getPeerKey("u-alice")).toBeNull();

    await vault.pinPeerKey("u-alice", key);

    expect(await vault.getPeerKey("u-alice")).toEqual(key);
    expect(await vault.getPeerKey("u-bob")).toBeNull();
  });

  it("reads a corrupt pin as none instead of throwing", async () => {
    const driver = createTestDriver();
    const corrupt = new Vault(driver);
    try {
      await corrupt.pinPeerKey("u-alice", {
        keyVersion: 1,
        publicKey: toBase64(new Uint8Array(1248)),
      });
      await driver.query(
        "UPDATE key_material SET value = ? WHERE key = ?",
        ["{not json", "peerKey:u-alice"],
        "run",
      );
      expect(await corrupt.getPeerKey("u-alice")).toBeNull();
    } finally {
      await corrupt.destroy();
    }
  });
});

describe("breach check", () => {
  const check = (recordId: string, version: number, count: number, vaultId = "v-personal") => ({
    recordId,
    version,
    clientUpdatedAt: `2026-10-0${version}T00:00:00.000Z`,
    vaultId,
    count,
    checkedAt: "2026-10-12T00:00:00.000Z",
  });
  const versionOf = ({ recordId, version, clientUpdatedAt }: ReturnType<typeof check>) => ({
    recordId,
    version,
    clientUpdatedAt,
  });

  it("is off by default and stores nothing while off", async () => {
    expect(await vault.isBreachCheckEnabled()).toBe(false);

    await vault.saveBreachChecks([check("r1", 1, 3)], [versionOf(check("r1", 1, 3))]);

    expect(await vault.getBreachChecks()).toEqual([]);
  });

  it("keeps only the results of current versions", async () => {
    await vault.setBreachCheckEnabled(true);
    await vault.saveBreachChecks([check("r1", 1, 3), check("r2", 1, 0)], []);
    expect(await vault.getBreachChecks()).toEqual([]);

    await vault.saveBreachChecks(
      [check("r1", 1, 3), check("r2", 1, 0)],
      [versionOf(check("r1", 1, 3)), versionOf(check("r2", 1, 0))],
    );
    await vault.saveBreachChecks([check("r1", 2, 0)], [versionOf(check("r1", 2, 0))]);

    expect(await vault.getBreachChecks()).toEqual([check("r1", 2, 0)]);
  });

  it("forgets every result when turned off", async () => {
    await vault.setBreachCheckEnabled(true);
    await vault.saveBreachChecks([check("r1", 1, 3)], [versionOf(check("r1", 1, 3))]);

    await vault.setBreachCheckEnabled(false);

    expect(await vault.isBreachCheckEnabled()).toBe(false);
    expect(await vault.getBreachChecks()).toEqual([]);
  });

  it("drops a purged record's results", async () => {
    await vault.saveVault(personal);
    await vault.upsertRecords([record("r1", 1)]);
    await vault.setBreachCheckEnabled(true);
    await vault.saveBreachChecks([check("r1", 1, 3)], [versionOf(check("r1", 1, 3))]);

    await vault.purgeRecords(["r1"]);

    expect(await vault.getBreachChecks()).toEqual([]);
  });

  it("reads one version's result, only while on", async () => {
    await vault.setBreachCheckEnabled(true);
    await vault.saveBreachChecks([check("r1", 1, 3)]);

    expect(await vault.getBreachCheck(versionOf(check("r1", 1, 3)))).toEqual(check("r1", 1, 3));
    expect(await vault.getBreachCheck(versionOf(check("r1", 2, 3)))).toBeNull();
    await vault.setBreachCheckEnabled(false);
    expect(await vault.getBreachCheck(versionOf(check("r1", 1, 3)))).toBeNull();
  });

  it("drops a removed vault's results", async () => {
    await vault.saveVault(personal);
    await vault.saveVault(vaultKey("v-work"));
    await vault.setBreachCheckEnabled(true);
    await vault.saveBreachChecks([check("r1", 1, 3), check("r2", 1, 5, "v-work")]);

    await vault.removeVault("v-work");

    expect(await vault.getBreachChecks()).toEqual([check("r1", 1, 3)]);
  });

  it("drops the results of a record purged on another device", async () => {
    await vault.upsertRecords([record("r1", 1)]);
    await vault.setBreachCheckEnabled(true);
    await vault.saveBreachChecks([check("r1", 1, 3)]);

    await vault.upsertRecords([
      record("r1", 2, { deleted_at: "2026-10-02T00:00:00.000Z", tombstoneKind: "purged" }),
    ]);

    expect(await vault.getBreachChecks()).toEqual([]);
  });

  it("is cleared with the profile", async () => {
    await vault.setBreachCheckEnabled(true);
    await vault.saveBreachChecks([check("r1", 1, 3)], [versionOf(check("r1", 1, 3))]);

    await vault.clear();

    expect(await vault.isBreachCheckEnabled()).toBe(false);
    expect(await vault.getBreachChecks()).toEqual([]);
  });
});

describe("pending link (ADR 0008 D4, Linking)", () => {
  const local = { profileId: "p-local", mode: "local", email: null, userId: null } as const;
  const recovery: RecoveryKeySchema = {
    ...recoveryWrap,
    recoveryVerifier: toBase64(new Uint8Array(32).fill(7)),
  };
  const sealed = {
    ciphertext: toBase64(new Uint8Array(80).fill(2)),
    nonce: toBase64(new Uint8Array(24).fill(3)),
  };
  const linked: LocalProfile = { ...local, mode: "linked", email: "a@b.c", userId: "u-1" };
  const serverWrap = { ...recoveryWrap, recoveryKekSalt: toBase64(new Uint8Array(32).fill(9)) };
  const secretKey = new TextEncoder().encode("L1ABCDEFGHJKMNPQRSTVWXYZ0123");

  it("is written next to the creation's recovery wrap, which stays", async () => {
    await vault.createLocalVault(accountKey, recovery, [personal], local);

    await vault.setPendingLink(sealed);

    expect(await vault.getPendingLink()).toEqual(sealed);
    expect(await vault.getRecoveryKeyMaterial()).toEqual(recovery);
  });

  it("is never written for a linked profile", async () => {
    await vault.setAccountKeyMaterial(accountKey, [personal], { profile: linked, recoveryWrap });

    await expect(vault.setPendingLink(sealed)).rejects.toThrow(/Not a local vault/);
    expect(await vault.getPendingLink()).toBeNull();
  });

  it("is dropped by a local recovery", async () => {
    await vault.createLocalVault(accountKey, recovery, [personal], local);
    await vault.setPendingLink(sealed);
    const nextRecovery = { ...recovery, recoveryVerifier: toBase64(new Uint8Array(32).fill(1)) };

    await vault.setLocalKeyMaterial(accountKey, nextRecovery);

    expect(await vault.getPendingLink()).toBeNull();
    expect(await vault.getRecoveryKeyMaterial()).toEqual(nextRecovery);
  });

  it("goes with the link's login, which stores the key and the server's wrap in one transaction", async () => {
    await vault.createLocalVault(accountKey, recovery, [personal], local);
    await vault.setPendingLink(sealed);

    await vault.setAccountKeyMaterial(accountKey, [personal], {
      profile: linked,
      recoveryWrap: serverWrap,
      secretKey,
    });

    expect(await vault.getPendingLink()).toBeNull();
    expect(await vault.getSecretKey()).toEqual(secretKey);
    expect(await vault.getRecoveryWrap()).toEqual(serverWrap);
  });

  it("stays, with nothing else written, when that transaction fails", async () => {
    await vault.createLocalVault(accountKey, recovery, [personal], local);
    await vault.setPendingLink(sealed);

    await expect(
      vault.setAccountKeyMaterial(accountKey, [personal], {
        profile: linked,
        recoveryWrap: { ...serverWrap, recoveryKekSalt: "not base64" },
        secretKey,
      }),
    ).rejects.toThrow();

    expect(await vault.getPendingLink()).toEqual(sealed);
    expect(await vault.getSecretKey()).toBeNull();
    expect(await vault.getRecoveryKeyMaterial()).toEqual(recovery);
  });

  describe("the vault kit", () => {
    const vaultKit = { ...sealed, nonce: toBase64(new Uint8Array(24).fill(8)) };

    it("is stored with the new vault, and only when given", async () => {
      await vault.createLocalVault(accountKey, recovery, [personal], local, vaultKit);

      expect(await vault.getVaultKit()).toEqual(vaultKit);
      expect(await vault.getPendingLink()).toBeNull();
    });

    it("is dropped by a local recovery", async () => {
      await vault.createLocalVault(accountKey, recovery, [personal], local, vaultKit);

      await vault.setLocalKeyMaterial(accountKey, recovery);

      expect(await vault.getVaultKit()).toBeNull();
    });

    it("goes with the link's login", async () => {
      await vault.createLocalVault(accountKey, recovery, [personal], local, vaultKit);

      await vault.setAccountKeyMaterial(accountKey, [personal], {
        profile: linked,
        recoveryWrap: serverWrap,
      });

      expect(await vault.getVaultKit()).toBeNull();
    });
  });
});
