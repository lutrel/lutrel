import { generateSecretKey } from "@repo/crypto";
import type {
  AccountKeyMaterial,
  EncryptedRecordSchema,
  MemberVault,
  RecoveryWrapSchema,
} from "@repo/schema";
import { toBase64 } from "@repo/util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ProfileExistsError,
  ProfileStore,
  profileDatabaseName,
  REGISTRY_DATABASE,
  type SecretKeyStorage,
} from "../src/profiles";
import type { LocalProfile } from "../src/schema/profile-schema";
import { clearLoginBundle } from "../src/session-persistence";
import { installFakeSealer } from "./fake-sealer";
import { createTestDatabases } from "./node-sqlite-driver";

vi.mock("../src/session-persistence", () => ({ clearLoginBundle: vi.fn() }));

const material: AccountKeyMaterial = {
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

const recoveryWrap: RecoveryWrapSchema = {
  recoveryKekSalt: toBase64(new Uint8Array(32).fill(4)),
  encryptedAccountKeyRecovery: toBase64(new Uint8Array(48).fill(5)),
  accountKeyEncryptionNonceRecovery: toBase64(new Uint8Array(24).fill(6)),
};

const personal: MemberVault = {
  vaultId: "v-personal",
  kind: "personal",
  role: "owner",
  keyVersion: 1,
  encryptedVaultKey: "enc",
  vaultKeyEncryptionNonce: "nonce",
  encryptedMeta: "meta",
  metaEncryptionNonce: "meta-nonce",
  previousKeys: [],
};

const ALICE: LocalProfile = {
  profileId: "p-alice",
  mode: "linked",
  email: "alice@example.com",
  userId: "u-alice",
};
const BOB: LocalProfile = {
  profileId: "p-bob",
  mode: "linked",
  email: "bob@example.com",
  userId: "u-bob",
};
const LOCAL: LocalProfile = { profileId: "p-local", mode: "local", email: null, userId: null };

function record(recordId: string): EncryptedRecordSchema {
  return {
    recordId,
    vaultId: "v-personal",
    version: 1,
    encryptedData: `data-${recordId}`,
    encryptionNonce: `nonce-${recordId}`,
    cryptoVersion: 1,
    keyVersion: 1,
    clientUpdatedAt: "2026-10-01T00:00:00.000Z",
    created_at: "2026-10-01T00:00:00.000Z",
    updated_at: "2026-10-01T00:00:00.000Z",
    deleted_at: null,
  };
}

let databases: ReturnType<typeof createTestDatabases>;
let store: ProfileStore;

beforeEach(() => {
  vi.mocked(clearLoginBundle).mockClear();
  installFakeSealer();
  databases = createTestDatabases();
  store = new ProfileStore(databases.open);
});

/** Add a profile the way an unlock does: its account key material and personal vault. */
async function add(profile: LocalProfile, name?: string) {
  return await store.create(
    profile,
    (vault) => vault.setAccountKeyMaterial(material, [personal], { profile, recoveryWrap }),
    { name },
  );
}

describe("ProfileStore registry", () => {
  it("starts empty, with only its own database", async () => {
    expect(await store.list()).toEqual([]);
    expect(databases.names()).toEqual([REGISTRY_DATABASE]);
  });

  it("answers reads without opening a registry that was never created", async () => {
    const opened: string[] = [];
    const store = new ProfileStore((name) => {
      const driver = databases.open(name);
      return {
        query: (...args) => {
          opened.push(name);
          return driver.query(...args);
        },
        transaction: (fn) => driver.transaction(fn),
        destroy: () => driver.destroy(),
        deleteDatabase: () => driver.deleteDatabase(),
        exists: async () => opened.includes(name),
      };
    });

    expect(await store.list()).toEqual([]);
    expect(await store.get(LOCAL.profileId)).toBeNull();
    expect(await store.findByUserId("u-alice")).toBeNull();
    expect(opened).toEqual([]);

    await store.create(LOCAL, (vault) =>
      vault.setAccountKeyMaterial(material, [personal], { profile: LOCAL }),
    );
    expect((await store.list()).map((p) => p.profileId)).toEqual([LOCAL.profileId]);
  });

  it("creates a profile in its own database and lists it", async () => {
    const { entry, vault } = await add(LOCAL, "  Travel  ");

    expect(entry).toMatchObject({ ...LOCAL, name: "Travel" });
    expect(entry.databaseName).toBe(profileDatabaseName(LOCAL.profileId));
    expect(databases.names()).toContain(entry.databaseName);
    expect(await vault.getProfile()).toEqual(LOCAL);
    expect(await store.list()).toEqual([entry]);
  });

  it("lists the most recently used profile first", async () => {
    await add(ALICE);
    await add(BOB);
    await add(LOCAL);
    vi.useFakeTimers({ now: Date.now() + 60_000, toFake: ["Date"] });
    try {
      await store.open(ALICE.profileId);
    } finally {
      vi.useRealTimers();
    }

    expect((await store.list())[0]?.profileId).toBe(ALICE.profileId);
  });

  it("finds a linked profile by userId", async () => {
    await add(ALICE);
    await add(LOCAL);

    expect((await store.findByUserId("u-alice"))?.profileId).toBe(ALICE.profileId);
    expect(await store.findByUserId("u-bob")).toBeNull();
  });

  it("refuses a second profile for the same id or the same account", async () => {
    await add(ALICE);

    await expect(add(ALICE)).rejects.toBeInstanceOf(ProfileExistsError);
    await expect(add({ ...BOB, userId: ALICE.userId })).rejects.toThrow();
    // The refused profile's database is gone again.
    expect(databases.names()).not.toContain(profileDatabaseName(BOB.profileId));
    expect((await store.list()).map((p) => p.profileId)).toEqual([ALICE.profileId]);
  });

  it("deletes the database again when filling it fails", async () => {
    await expect(
      store.create(LOCAL, async () => {
        throw new Error("disk full");
      }),
    ).rejects.toThrow("disk full");

    expect(await store.list()).toEqual([]);
    expect(databases.names()).not.toContain(profileDatabaseName(LOCAL.profileId));
  });

  it("mirrors profile changes and renames", async () => {
    await add(ALICE);
    await store.update({ ...ALICE, email: "alice@new.example" });
    await store.rename(ALICE.profileId, "Work");

    expect(await store.get(ALICE.profileId)).toMatchObject({
      email: "alice@new.example",
      name: "Work",
    });
  });

  it("records the last export, none for a new profile", async () => {
    const { entry } = await add(LOCAL);
    expect(entry.lastExportAt).toBeNull();

    await store.markExported(LOCAL.profileId, new Date("2026-10-05T12:00:00.000Z"));

    expect((await store.get(LOCAL.profileId))?.lastExportAt).toBe("2026-10-05T12:00:00.000Z");
  });
});

describe("ProfileStore isolation", () => {
  it("keeps each profile's records in its own database", async () => {
    const alice = (await add(ALICE)).vault;
    const bob = (await add(BOB)).vault;
    await alice.upsertRecords([record("r-alice")]);
    await bob.upsertRecords([record("r-bob")]);

    expect((await alice.getAllLatest()).map((r) => r.recordId)).toEqual(["r-alice"]);
    expect((await bob.getAllLatest()).map((r) => r.recordId)).toEqual(["r-bob"]);
  });

  it("opens a profile's vault once and reopens its data after closing", async () => {
    const { vault } = await add(ALICE);
    await vault.upsertRecords([record("r1")]);

    expect(await store.open(ALICE.profileId)).toBe(vault);
    await store.close(ALICE.profileId);
    const reopened = await store.open(ALICE.profileId);

    expect(reopened).not.toBe(vault);
    expect((await reopened.getAllLatest()).map((r) => r.recordId)).toEqual(["r1"]);
  });

  it("runs withVault against a closed profile and closes it again", async () => {
    await add(ALICE);
    await store.close(ALICE.profileId);

    expect(await store.withVault(ALICE.profileId, (v) => v.getProfile())).toEqual(ALICE);
  });
});

describe("ProfileStore removal", () => {
  it("removes one profile: its database, persisted login and registry row", async () => {
    await add(ALICE);
    const { vault: bob } = await add(BOB);
    await bob.upsertRecords([record("r-bob")]);

    await store.remove(ALICE.profileId);

    expect((await store.list()).map((p) => p.profileId)).toEqual([BOB.profileId]);
    expect(databases.names()).not.toContain(profileDatabaseName(ALICE.profileId));
    expect(clearLoginBundle).toHaveBeenCalledWith(ALICE.profileId);
    expect((await bob.getAllLatest()).map((r) => r.recordId)).toEqual(["r-bob"]);
  });

  it("removes a profile that isn't open", async () => {
    await add(LOCAL);
    await store.close(LOCAL.profileId);

    await store.remove(LOCAL.profileId);

    expect(await store.list()).toEqual([]);
    expect(databases.names()).toEqual([REGISTRY_DATABASE]);
  });

  it("starts a removed profile over empty when it's added again", async () => {
    const { vault } = await add(ALICE);
    await vault.upsertRecords([record("r1")]);
    await store.remove(ALICE.profileId);

    const { vault: again } = await add(ALICE);
    expect(await again.getAllLatest()).toEqual([]);
  });

  it("deletes the profile's secret key with it", async () => {
    await add(ALICE);
    await store.saveSecretKey(ALICE.profileId, generateSecretKey());

    await store.remove(ALICE.profileId);
    await add(ALICE);

    expect(await store.loadSecretKey(ALICE.profileId)).toBeNull();
  });

  it("removes all profiles", async () => {
    await add(ALICE);
    await add(BOB);
    await add(LOCAL);

    const removed = await store.removeAll();

    expect(removed.map((p) => p.profileId).sort()).toEqual(["p-alice", "p-bob", "p-local"]);
    expect(await store.list()).toEqual([]);
    expect(databases.names()).toEqual([REGISTRY_DATABASE]);
    expect(clearLoginBundle).toHaveBeenCalledTimes(3);
  });
});

describe("ProfileStore secret key", () => {
  it("keeps it in the profile database until it is deleted", async () => {
    const { vault } = await add(ALICE);
    await add(BOB);
    const secretKey = generateSecretKey();

    await store.saveSecretKey(ALICE.profileId, secretKey);
    expect(await vault.getSecretKey()).toEqual(secretKey);
    await store.close(ALICE.profileId);

    expect(await store.loadSecretKey(ALICE.profileId)).toEqual(secretKey);
    expect(await store.loadSecretKey(BOB.profileId)).toBeNull();
    await store.saveSecretKey(ALICE.profileId, null);
    expect(await store.loadSecretKey(ALICE.profileId)).toBeNull();
  });

  it("reads a malformed entry as none", async () => {
    const { vault } = await add(ALICE);
    await vault.setSecretKey(new TextEncoder().encode("L1-not-a-key"));

    expect(await store.loadSecretKey(ALICE.profileId)).toBeNull();
  });

  it("uses the platform's store when one is handed over, and clears it on removal", async () => {
    const kept = new Map<string, Uint8Array>();
    const secretKeys: SecretKeyStorage = {
      load: async (profileId) => kept.get(profileId) ?? null,
      save: async (profileId, secretKey) => void kept.set(profileId, secretKey.slice()),
      clear: async (profileId) => void kept.delete(profileId),
    };
    store = new ProfileStore(databases.open, { secretKeys });
    const { vault } = await add(ALICE);
    const secretKey = generateSecretKey();

    await store.saveSecretKey(ALICE.profileId, secretKey);
    expect(await store.loadSecretKey(ALICE.profileId)).toEqual(secretKey);
    expect(await vault.getSecretKey()).toBeNull();
    await expect(store.saveSecretKey("p-unknown", secretKey)).rejects.toThrow();

    await store.remove(ALICE.profileId);
    expect(kept.size).toBe(0);
  });

  it("stores a linked account's proven key with its key material (ADR 0008 D4, Linking)", async () => {
    const { vault } = await add(LOCAL);
    const linked: LocalProfile = { ...LOCAL, mode: "linked", email: "a@b.c", userId: "u-1" };
    const secretKey = generateSecretKey();

    await store.setAccountKeyMaterial(LOCAL.profileId, material, [personal], {
      profile: linked,
      recoveryWrap,
      secretKey,
    });

    expect(await vault.getSecretKey()).toEqual(secretKey);
    expect(await vault.getProfile()).toEqual(linked);
  });

  it("puts that key in the platform's store first, never in the profile database", async () => {
    const kept = new Map<string, Uint8Array>();
    const order: string[] = [];
    const secretKeys: SecretKeyStorage = {
      load: async (profileId) => kept.get(profileId) ?? null,
      save: async (profileId, secretKey) => {
        order.push("key");
        kept.set(profileId, secretKey.slice());
      },
      clear: async (profileId) => void kept.delete(profileId),
    };
    store = new ProfileStore(databases.open, { secretKeys });
    const { vault } = await add(LOCAL);
    const write = vault.setAccountKeyMaterial.bind(vault);
    vi.spyOn(vault, "setAccountKeyMaterial").mockImplementation(async (...args) => {
      order.push("material");
      await write(...args);
    });
    const secretKey = generateSecretKey();

    await store.setAccountKeyMaterial(LOCAL.profileId, material, [personal], {
      profile: { ...LOCAL, mode: "linked", email: "a@b.c", userId: "u-1" },
      recoveryWrap,
      secretKey,
    });

    expect(order).toEqual(["key", "material"]);
    expect(kept.get(LOCAL.profileId)).toEqual(secretKey);
    expect(await vault.getSecretKey()).toBeNull();
  });
});
