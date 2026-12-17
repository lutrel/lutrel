import { getPasswordKekParams, setPasswordKekParams } from "@repo/crypto";
import type {
  EncryptedRecordSchema,
  LoginRecord,
  MemberVault,
  PushChange,
  PushResult,
  RecordData,
} from "@repo/schema";
import { secretsStore, Vault } from "@repo/store";
import { createTestDriver } from "@repo/store/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateLocalVault } from "../src/account/create-local-vault";
import { RecordRepository } from "../src/records/record-repository";
import { resolveRecordConflict } from "../src/records/resolve-record-conflict";
import { SyncManager } from "../src/sync-manager";
import { decryptRecord } from "../src/util/decrypt-record";
import { reencryptForPush } from "../src/vaults/rekey";

type ServerRow = EncryptedRecordSchema & { clientChangeId: string };
type Failure = Extract<PushResult, { status: "stale" | "rejected" }>;

/**
 * Two devices of one user through an in-memory server that answers pushes like `record.push`
 * (docs/architecture/vaults-and-sync.md, Vaults and sync).
 */
class FakeServer {
  rows: ServerRow[] = [];
  /** How many more pushes get through before the network drops (none: never). */
  pushesBeforeOutage: number | undefined;
  /** Runs once, right before the next push is applied (e.g. another device writes first). */
  beforeNextPush: (() => Promise<void>) | undefined;

  constructor(private vaults: MemberVault[]) {}

  /** Another device rotated a vault's key (`vault.rotateKey`): its wrap and chain replace the old. */
  rotate(rotated: MemberVault) {
    this.vaults = this.vaults.map((v) => (v.vaultId === rotated.vaultId ? rotated : v));
  }

  private keyVersion(vaultId: string) {
    return this.vaults.find((v) => v.vaultId === vaultId)?.keyVersion;
  }

  head(recordId: string) {
    return this.rows.filter((r) => r.recordId === recordId).at(-1);
  }

  pull = async () => ({
    records: [...this.rows],
    vaults: this.vaults,
    cursors: {},
    hasMore: false,
    serverTimestamp: new Date().toISOString(),
  });

  push = async (changes: PushChange[]): Promise<PushResult[]> => {
    if (this.pushesBeforeOutage !== undefined && this.pushesBeforeOutage-- <= 0) {
      throw new Error("NETWORK");
    }
    const before = this.beforeNextPush;
    this.beforeNextPush = undefined;
    await before?.();

    const results = [...new Set(changes.map((c) => c.recordId))].flatMap((recordId) =>
      this.applyChain(
        recordId,
        changes.filter((c) => c.recordId === recordId),
      ),
    );
    // In the order of the changes.
    return changes.map((c) => results.find((r) => r.clientChangeId === c.clientChangeId)!);
  };

  /** A record's changes, all or nothing. */
  private applyChain(recordId: string, chain: PushChange[]): PushResult[] {
    const staged: ServerRow[] = [];
    const answers: PushResult[] = [];
    let head = this.head(recordId);
    let failure: Failure | null = null;

    for (const change of chain) {
      const { clientChangeId } = change;
      const stored = this.rows.find(
        (r) => r.recordId === recordId && r.clientChangeId === clientChangeId,
      );
      if (stored) {
        answers.push({ clientChangeId, status: "applied", record: stored });
        continue;
      }
      failure ??= this.refusal(change, head);
      if (failure) {
        answers.push({ ...failure, clientChangeId });
        continue;
      }
      head = stagedRow(change, head);
      staged.push(head);
      answers.push({ clientChangeId, status: "applied", record: head });
    }

    if (!failure) {
      this.rows.push(...staged);
      return answers;
    }
    const first = failure;
    return answers.map((a) =>
      a.status === "applied" && !staged.includes(a.record as ServerRow)
        ? a
        : { ...first, clientChangeId: a.clientChangeId },
    );
  }

  private refusal(change: PushChange, head: ServerRow | undefined): Failure | null {
    const { clientChangeId } = change;
    if (change.keyVersion !== this.keyVersion(change.vaultId))
      return { clientChangeId, status: "rejected", reason: "key_version" };
    if ((head?.version ?? 0) !== change.baseVersion)
      return {
        clientChangeId,
        status: "stale",
        headVersion: this.head(change.recordId)?.version ?? 0,
      };
    return null;
  }
}

/** The server's row for an applied change on top of `head`. */
function stagedRow(change: PushChange, head: ServerRow | undefined): ServerRow {
  const now = new Date().toISOString();
  const deleted = change.op === "delete";
  return {
    recordId: change.recordId,
    vaultId: change.vaultId,
    encryptedData: change.encryptedData,
    encryptionNonce: change.encryptionNonce,
    cryptoVersion: change.cryptoVersion,
    keyVersion: change.keyVersion,
    tombstoneKind: deleted ? (change.tombstoneKind ?? null) : null,
    version: (head?.version ?? 0) + 1,
    clientUpdatedAt: change.clientUpdatedAt,
    clientChangeId: change.clientChangeId,
    created_at: now,
    updated_at: now,
    deleted_at: deleted ? now : null,
  };
}

/** A row as a device pulls it: sealed. */
function openServerRow(row: ServerRow) {
  return decryptRecord({ ...row, syncState: "synced" });
}

class Device {
  readonly vault = new Vault(createTestDriver());
  readonly records = new RecordRepository(this.vault);
  readonly sync: SyncManager;

  constructor(server: FakeServer) {
    this.sync = new SyncManager(this.vault, {
      pull: server.pull,
      push: (changes) => server.push(changes),
      resolveConflict: resolveRecordConflict,
      // One user: both devices share `secretsStore`, as each would hold the same keys.
      onVaultsChanged: (list) => void secretsStore.loadVaultKeys(list),
      prepareOutbox: () => reencryptForPush(this.vault),
    });
  }

  async read(recordId: string) {
    const row = await this.vault.getByRecordId(recordId);
    return row && { ...decryptRecord(row), deleted: row.deleted_at !== null };
  }
}

let vaults: MemberVault[];
const previousParams = getPasswordKekParams();
beforeAll(async () => {
  setPasswordKekParams({ t: 1, m: 8, p: 1 });
  const generated = await generateLocalVault("pw");
  secretsStore.unlockWithAccountKey(generated.accountKey);
  secretsStore.loadVaultKeys(generated.vaults);
  vaults = generated.vaults;
});
afterAll(() => {
  secretsStore.lock();
  setPasswordKekParams(previousParams);
});

let server: FakeServer;
let a: Device;
let b: Device;
let recordId: string;
const original: LoginRecord = { type: "login", title: "GitHub", username: "jana", password: "pw" };

function clock(hhmm: string) {
  vi.setSystemTime(new Date(`2026-10-06T${hhmm}:00.000Z`));
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  server = new FakeServer(vaults);
  a = new Device(server);
  b = new Device(server);

  clock("09:00");
  recordId = (await a.records.create(original)).recordId;
  await a.sync.sync();
  await b.sync.sync();
});
afterEach(async () => {
  vi.useRealTimers();
  await a.vault.destroy();
  await b.vault.destroy();
});

const ref = () => ({ recordId, vaultId: vaults[0]!.vaultId });
const edit = (device: Device, data: Partial<RecordData>) =>
  device.records.update(ref(), { ...original, ...data } as RecordData);

async function bothSync() {
  clock("10:10");
  await a.sync.sync(); // A was offline until now
  await b.sync.sync();
}

describe("syncing a record edited on two devices", () => {
  it("keeps A's offline note and B's online username, with A's edit in the history", async () => {
    clock("10:00");
    await edit(a, { note: "from A" }); // offline
    clock("10:05");
    await edit(b, { username: "bob" });
    await b.sync.sync();

    await bothSync();

    for (const device of [a, b]) {
      expect(await device.read(recordId)).toMatchObject({ username: "bob", note: "from A" });
    }
    expect(await a.vault.countPendingChanges()).toBe(0);
    const history = server.rows.map(openServerRow);
    expect(history).toMatchObject([
      { username: "jana" },
      { username: "bob" },
      { username: "jana", note: "from A" }, // A's original edit
      { username: "bob", note: "from A" },
    ]);
    expect((await b.vault.getRecordHistory(recordId)).length).toBe(4);
  });

  it("gives a field changed on both devices to the later edit, not the later sync", async () => {
    clock("10:00");
    await edit(a, { username: "from-a" }); // offline, synced last
    clock("10:05");
    await edit(b, { username: "from-b" });
    await b.sync.sync();

    await bothSync();

    expect(await a.read(recordId)).toMatchObject({ username: "from-b" });
    expect(await b.read(recordId)).toMatchObject({ username: "from-b" });
  });

  it("keeps the later offline edit over an earlier online one", async () => {
    clock("09:55");
    await edit(b, { username: "from-b" });
    await b.sync.sync();
    clock("10:00");
    await edit(a, { username: "from-a" });

    await bothSync();

    expect(await b.read(recordId)).toMatchObject({ username: "from-a" });
  });

  it("pushes the losing edit and the merge together, or neither", async () => {
    clock("10:00");
    await edit(a, { note: "from A" }); // offline
    clock("10:05");
    await edit(b, { username: "bob" });
    await b.sync.sync();

    // A's first push is stale and the pull merges. Before A pushes its original
    // edit and the merge, B writes again: neither goes in, so no device ever
    // pulls A's original edit (without B's username) as the head.
    clock("10:10");
    server.beforeNextPush = async () => {
      server.beforeNextPush = async () => {
        await edit(b, { username: "bob", title: "Renamed by B" });
        await b.sync.sync();
      };
    };
    await a.sync.sync();
    expect(server.rows.map(openServerRow)).toMatchObject([
      { username: "jana" },
      { username: "bob" },
      { username: "bob", title: "Renamed by B" },
    ]);
    expect(await a.vault.countPendingChanges()).toBe(2);

    clock("10:20");
    await a.sync.sync();
    await b.sync.sync();

    for (const device of [a, b]) {
      expect(await device.read(recordId)).toMatchObject({
        username: "bob",
        note: "from A",
        title: "Renamed by B",
      });
    }
    expect(await a.vault.countPendingChanges()).toBe(0);
  });

  it("stores a change once when the response to its push got lost", async () => {
    clock("10:00");
    await edit(a, { note: "once" });
    const push = server.push;
    server.push = async (changes) => {
      await push(changes);
      throw new Error("NETWORK"); // stored, but the answer never arrives
    };
    await a.sync.sync();
    server.push = push;
    expect(server.rows).toHaveLength(2);
    expect(await a.vault.countPendingChanges()).toBe(1);

    await a.sync.sync();

    expect(server.rows).toHaveLength(2);
    expect(await a.vault.countPendingChanges()).toBe(0);
    expect(await a.read(recordId)).toMatchObject({ note: "once" });
  });

  it("parks a rejected change with its record's later edits, until retried", async () => {
    clock("10:00");
    await edit(a, { note: "first" });
    const push = server.push;
    server.push = async (changes) =>
      changes.map((c) => ({
        clientChangeId: c.clientChangeId,
        status: "rejected",
        reason: "forbidden",
      }));
    await a.sync.sync();
    server.push = push;

    clock("10:05");
    await edit(a, { note: "second" });
    await a.sync.sync();

    expect(server.rows).toHaveLength(1);
    expect(a.sync.getStatus()).toMatchObject({ pending: 2, parked: 1 });
    const parked = await a.vault.getParkedChanges();
    expect(parked).toHaveLength(1);
    expect(parked[0]).toMatchObject({ attempts: 1, lastError: "rejected: forbidden" });
    expect(parked[0]!.record.recordId).toBe(recordId);

    await a.sync.retryParked();
    await a.sync.sync();

    expect(server.rows).toHaveLength(3);
    expect(a.sync.getStatus()).toMatchObject({ pending: 0, parked: 0 });
    expect(await b.sync.sync()).toBe(true);
    expect(await b.read(recordId)).toMatchObject({ note: "second" });
  });

  it("keeps a record deleted on both devices deleted", async () => {
    clock("10:00");
    await a.records.delete(recordId);
    clock("10:05");
    await b.records.delete(recordId);
    await b.sync.sync();

    await bothSync();

    for (const device of [a, b]) {
      expect(await device.vault.getAllLatest()).toEqual([]);
      expect(await device.read(recordId)).toMatchObject({ deleted: true });
    }
    expect(await a.vault.countPendingChanges()).toBe(0);
    // A's pending delete goes once B's tombstone is pulled: no second tombstone on top.
    expect(server.rows.map((row) => row.deleted_at !== null)).toEqual([false, true]);
  });

  it("restores a record deleted and restored offline while the other device deleted it", async () => {
    clock("10:00");
    await a.records.delete(recordId);
    clock("10:01");
    await edit(a, { note: "restored" }); // still offline
    clock("10:05");
    await b.records.delete(recordId);
    await b.sync.sync();

    await bothSync();

    for (const device of [a, b]) {
      expect(await device.read(recordId)).toMatchObject({ note: "restored", deleted: false });
    }
    expect(await a.vault.countPendingChanges()).toBe(0);
  });

  it("restores a record deleted offline but edited on the other device", async () => {
    clock("10:00");
    await a.records.delete(recordId);
    clock("10:05");
    await edit(b, { password: "new" });
    await b.sync.sync();

    await bothSync();

    for (const device of [a, b]) {
      expect(await device.read(recordId)).toMatchObject({ password: "new", deleted: false });
    }
  });

  it("restores a record deleted online but edited offline", async () => {
    clock("10:00");
    await edit(a, { note: "keep me" });
    clock("10:05");
    await b.records.delete(recordId);
    await b.sync.sync();

    await bothSync();

    for (const device of [a, b]) {
      expect(await device.read(recordId)).toMatchObject({ note: "keep me", deleted: false });
    }
  });
});

describe("rotating a vault key while another device edits offline", () => {
  /** Device A rotates the personal vault's key, as `useVaultActions().rotateVaultKey` does. */
  async function rotateOnA(): Promise<MemberVault> {
    const vault = (await a.vault.getVaults())[0]!;
    const {
      previousKey,
      memberKeys: _memberKeys,
      ...rotated
    } = await secretsStore.rotateVaultKey(vault);
    const next = { ...vault, ...rotated, previousKeys: [...vault.previousKeys, previousKey] };
    await a.vault.setRekeyTarget(vault.vaultId, next.keyVersion);
    server.rotate(next);
    await a.vault.saveVault(next);
    secretsStore.loadVaultKeys([next]);
    return next;
  }

  afterEach(() => {
    // Back to the first key for the other tests.
    secretsStore.loadVaultKeys(vaults);
  });

  it("re-encrypts the records and the offline edit, keeping every version readable", async () => {
    clock("10:00");
    await edit(b, { note: "from B" }); // offline, under the old key

    await rotateOnA();
    clock("10:05");
    await a.sync.sync();

    expect(server.head(recordId)).toMatchObject({ version: 2, keyVersion: 2 });
    expect(await a.vault.getRekeyTargets()).toEqual({});
    expect(await a.read(recordId)).toMatchObject({ username: "jana" });

    // B's push is turned down (old key); the pull brings the new key, the edit goes up re-encrypted.
    clock("10:10");
    expect(await b.sync.sync()).toBe(true);

    expect(await b.vault.countPendingChanges()).toBe(0);
    expect(server.rows.map((r) => r.keyVersion)).toEqual([1, 2, 2]);
    expect(server.rows.map(openServerRow)).toMatchObject([
      { username: "jana" },
      { username: "jana" }, // the re-encryption
      { username: "jana", note: "from B" },
    ]);
    await a.sync.sync();
    for (const device of [a, b]) {
      expect(await device.read(recordId)).toMatchObject({ note: "from B" });
      expect((await device.vault.getRecordHistory(recordId)).length).toBe(3);
    }
  });

  it("finishes a rotation past a record its old key can't open, reporting it once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const broken = crypto.randomUUID();
    await a.vault.writeLocalChanges([
      {
        kind: "create",
        recordId: broken,
        vaultId: vaults[0]!.vaultId,
        encryptedData: btoa("not a ciphertext of this vault"),
        encryptionNonce: btoa("n".repeat(24)),
        cryptoVersion: 1,
        keyVersion: 1,
        clientUpdatedAt: new Date().toISOString(),
      },
    ]);
    await rotateOnA();

    await reencryptForPush(a.vault);
    await reencryptForPush(a.vault);

    expect(await a.vault.getRekeyTargets()).toEqual({});
    expect(await a.vault.getByRecordId(recordId)).toMatchObject({ keyVersion: 2 });
    expect(await a.vault.getByRecordId(broken)).toMatchObject({ keyVersion: 1 });
    expect(warn.mock.calls.filter(([m]) => String(m).includes(broken))).toHaveLength(1);
    warn.mockRestore();
  });

  it("re-encrypts a local vault's history in place before its first push", async () => {
    const local = new Device(server);
    try {
      const created = await local.records.create({ ...original, title: "Local" });
      await local.records.update(created, { ...original, title: "Local 2" });
      // Not synced: everything is pending, like a local vault waiting to be linked.
      await rotateOnA();
      await local.vault.saveVault((await a.vault.getVaults())[0]!);

      await local.sync.sync();

      const pushed = server.rows.filter((r) => r.recordId === created.recordId);
      expect(pushed.map((r) => [r.version, r.keyVersion])).toEqual([
        [1, 2],
        [2, 2],
      ]);
      expect(pushed.map((row) => openServerRow(row).title)).toEqual(["Local", "Local 2"]);
    } finally {
      await local.vault.destroy();
    }
  });
});

describe("a server tampering with the history (ADR 0001 D11)", () => {
  const forged = (row: ServerRow, overrides: Partial<ServerRow>): ServerRow => ({
    ...row,
    version: server.head(recordId)!.version + 1,
    clientChangeId: crypto.randomUUID(),
    ...overrides,
  });

  it("ignores an old version served as a newer one, or as a tombstone", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    clock("10:00");
    await edit(a, { username: "new" });
    await a.sync.sync();
    const first = server.rows[0]!;
    await b.sync.sync();
    const versions = async () => (await b.vault.getRecordHistory(recordId)).map((r) => r.version);
    const before = await versions();

    server.rows.push(forged(first, {}));
    await b.sync.sync();
    expect(await b.read(recordId)).toMatchObject({ username: "new", deleted: false });

    server.rows.push(forged(first, { deleted_at: new Date().toISOString() }));
    await b.sync.sync();
    expect(await b.read(recordId)).toMatchObject({ username: "new", deleted: false });
    expect(await versions()).toEqual(before);
    warn.mockRestore();
  });

  it("ignores a purge no vault member sealed, keeping the history", async () => {
    const head = server.head(recordId)!;
    server.rows.push(
      forged(head, {
        encryptedData: "",
        encryptionNonce: "",
        deleted_at: new Date().toISOString(),
        tombstoneKind: "purged",
      }),
    );

    await b.sync.sync();

    expect(await b.read(recordId)).toMatchObject({ username: "jana", deleted: false });
  });

  it("takes a purge pushed by the other device", async () => {
    await a.records.purge([recordId]);
    await a.sync.sync();
    expect(server.head(recordId)).toMatchObject({ tombstoneKind: "purged", cryptoVersion: 1 });

    await b.sync.sync();

    expect(await b.vault.getRecordHistory(recordId)).toMatchObject([{ tombstoneKind: "purged" }]);
  });
});
