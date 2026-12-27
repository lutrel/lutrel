import type { BiometricKeyMaterial, SecretKey } from "@repo/crypto";
import {
  ACCOUNT_KEY_MATERIAL_KEYS,
  type AccountKeyMaterial,
  canWriteVault,
  type EncryptedRecordSchema,
  type EncryptedVaultMeta,
  type MemberVault,
  type RecoveryKeySchema,
  type RecoveryWrapSchema,
  type SealedPendingLink,
  type SealedPendingRecovery,
  type SealedVaultKit,
  type UserPublicKey,
} from "@repo/schema";
import { inArray } from "drizzle-orm";
import type { SqlDriver } from "./driver";
import { createLocalDb, type LocalDb } from "./local-db";
import { migrate } from "./migrations";
import {
  type BreachCheck,
  type BreachCheckVersion,
  clearBreachChecks,
  clearProfileSettingsTable,
  deleteBreachChecksOf,
  deleteVaultBreachChecks,
  getBreachCheck,
  getBreachChecks,
  isBreachCheckEnabled,
  retainBreachChecks,
  setBreachCheckEnabled,
  upsertBreachChecks,
} from "./schema/breach-schema";
import {
  clearBiometricKey,
  clearKeysTable,
  clearPendingLink,
  clearPendingRecovery,
  clearVaultKit,
  getAccountKey,
  getBiometricKey,
  getPeerKey,
  getPendingLink,
  getPendingRecovery,
  getRecoveryKey,
  getRecoveryWrap,
  getSecretKey,
  getVaultKit,
  isPeerRemoved,
  replaceRecoveryWrap,
  setPeerKey,
  setPeerRemoved,
  setPendingLink,
  setPendingRecovery,
  setSecretKey,
  setVaultKit,
  upsertAccountKey,
  upsertBiometricKey,
  upsertRecoveryKey,
} from "./schema/keys-schema";
import {
  clearKnownVaultsTable,
  getKnownVaults,
  rememberVaults,
} from "./schema/known-vaults-schema";
import {
  ackPendingChange,
  type ConflictResolver,
  clearOutboxTable,
  countParkedChanges,
  countPendingChanges,
  deleteVaultChanges,
  dropDeletesOfTombstones,
  dropPurgedHistory,
  failPendingChange,
  getHead,
  getParkedChanges,
  getPendingChanges,
  getPendingUnderOldKeys,
  getRecordHistory,
  type LocalRecordChange,
  type LocalRecordVersion,
  type PendingChange,
  parkPendingChange,
  purgeRecord,
  type RecordCiphertext,
  RecordWriteError,
  type ReencryptedVersion,
  rebasePendingVersions,
  replacePendingCiphertexts,
  retryParkedChanges,
  writeLocalChange,
} from "./schema/outbox-schema";
import {
  clearProfileTable,
  getProfile,
  type LocalProfile,
  replaceProfile,
} from "./schema/profile-schema";
import {
  clearRecordsTable,
  deleteVaultRecords,
  getAllRecordsLatest,
  getByRecordId,
  getDeletedRecords,
  getRecordHeads,
  type RecordHead,
  type SealCheck,
  upsertRecords,
  withoutForgedRows,
} from "./schema/records-schema";
import {
  clearRevokedTables,
  deleteRevokedVault,
  getRevokedVaults,
  keepRevokedChanges,
  type RevokedVault,
} from "./schema/revoked-schema";
import {
  clearRekeyTarget,
  clearSyncTable,
  deleteSyncCursors,
  getRekeyTargets,
  getSyncCursors,
  setRekeyTarget,
  setSyncCursors,
} from "./schema/sync-schema";
import {
  keyMaterial,
  profile as profileTable,
  records,
  vaults as vaultsTable,
} from "./schema/tables";
import {
  clearVaultsTable,
  deleteVaultRows,
  getVaults,
  replaceVaults,
  setVaultMeta,
  upsertVault,
} from "./schema/vaults-schema";

/** `createLocalVault` on a device that already holds a vault. */
export class VaultExistsError extends Error {
  override message = "This device already holds a vault";
}

/**
 * Drop vaults from the device with everything in them: records, unsent changes,
 * pull cursors and unfinished rotations. Changes first: they are found through
 * the records.
 */
async function dropVaults(vaultIds: readonly string[], db: LocalDb) {
  await deleteVaultChanges(vaultIds, db);
  await deleteVaultRecords(vaultIds, db);
  await deleteSyncCursors(vaultIds, db);
  await deleteVaultBreachChecks(vaultIds, db);
}

/** Records a pulled `purged` tombstone deleted for good take their breach results along. */
async function dropPurgedBreachChecks(pulled: readonly EncryptedRecordSchema[], db: LocalDb) {
  const purged = pulled.filter((r) => r.tombstoneKind === "purged").map((r) => r.recordId);
  await deleteBreachChecksOf(purged, db);
}

/**
 * The server's vault list breaks what this device saw before (`checkVaultList`):
 * a vault's key version went down, or the personal vault moved. Nothing of it
 * is applied.
 */
export class VaultListRejectedError extends Error {
  readonly reason: "key-rollback" | "personal-vault";

  constructor(reason: "key-rollback" | "personal-vault") {
    super(
      reason === "key-rollback"
        ? "The server's vault list lowers a vault's key version"
        : "The server's vault list changes or omits the personal vault",
    );
    this.name = "VaultListRejectedError";
    this.reason = reason;
  }
}

/**
 * The server's vault list leaves out `vaultIds`, at least `MASS_VAULT_LOSS` of
 * the device's vaults at once. Nothing is applied until the user confirms
 * dropping them (`applySync`'s `allowVaultLoss`).
 */
export class VaultsMissingError extends Error {
  readonly vaultIds: readonly string[];

  constructor(vaultIds: readonly string[]) {
    super(`The server no longer lists ${vaultIds.length} of this device's vaults`);
    this.name = "VaultsMissingError";
    this.vaultIds = vaultIds;
  }
}

/** Losing this many vaults in one pull needs the user's confirmation; a single removal doesn't. */
export const MASS_VAULT_LOSS = 2;

/**
 * Refuse a vault list from the server that breaks continuity with what the
 * device saw before (`knownVaults`, and the cached list for devices from before
 * it): a key version below the highest seen, a personal vault other than the
 * one known (or none, or two), and, with `loss`, `MASS_VAULT_LOSS` or more
 * cached vaults missing unless all of them were confirmed.
 */
async function checkVaultList(
  incoming: readonly MemberVault[],
  db: LocalDb,
  loss?: { allowed: ReadonlySet<string> },
) {
  const cached = await getVaults(db);
  const known = await getKnownVaults(db);

  const personal = incoming.filter((v) => v.kind === "personal");
  const knownPersonal =
    known.find((v) => v.kind === "personal") ?? cached.find((v) => v.kind === "personal");
  if (personal.length !== 1 || (knownPersonal && personal[0]!.vaultId !== knownPersonal.vaultId)) {
    throw new VaultListRejectedError("personal-vault");
  }

  const floors = new Map<string, number>();
  for (const v of [...cached, ...known]) {
    floors.set(v.vaultId, Math.max(floors.get(v.vaultId) ?? 0, v.keyVersion));
  }
  if (incoming.some((v) => v.keyVersion < (floors.get(v.vaultId) ?? 0))) {
    throw new VaultListRejectedError("key-rollback");
  }

  if (loss) {
    const listed = new Set(incoming.map((v) => v.vaultId));
    const missing = cached.map((v) => v.vaultId).filter((id) => !listed.has(id));
    if (missing.length >= MASS_VAULT_LOSS && missing.some((id) => !loss.allowed.has(id))) {
      throw new VaultsMissingError(missing);
    }
  }
}

async function acceptVaultList(
  incoming: readonly MemberVault[],
  db: LocalDb,
  loss?: { allowed: ReadonlySet<string> },
) {
  await checkVaultList(incoming, db, loss);
  // The cached list too: on a device from before `knownVaults`, a vault dropped now would lose its floor.
  await rememberVaults([...(await getVaults(db)), ...incoming], db);
}

/** One pull from the server: changed records plus the full list of the user's vaults. */
export type SyncBatch = {
  records: EncryptedRecordSchema[];
  vaults: MemberVault[];
  /** vaultId → the vault's next pull cursor. */
  cursors: Record<string, number>;
  serverTimestamp: string;
};

/** Whether two vault lists hold the same vaults with the same wraps, roles and metadata. */
export function sameVaults(a: readonly MemberVault[], b: readonly MemberVault[]): boolean {
  if (a.length !== b.length) return false;
  const byId = new Map(a.map((vault) => [vault.vaultId, vault]));
  return b.every((vault) => {
    const other = byId.get(vault.vaultId);
    return (
      other !== undefined &&
      (Object.keys(vault) as (keyof MemberVault)[]).every((key) =>
        key === "previousKeys"
          ? JSON.stringify(other[key]) === JSON.stringify(vault[key])
          : other[key] === vault[key],
      )
    );
  });
}

/**
 * Whether any trace of a vault is on the device: raw rows, not the parsed
 * profile or key material (those read as "nothing" when a row is malformed).
 * Biometric key rows alone don't count: without an account key they open nothing.
 * Sequential: the queries share one (transaction) connection.
 */
async function holdsAnyData(db: LocalDb): Promise<boolean> {
  const probes = [
    () => db.select({ id: profileTable.profileId }).from(profileTable).limit(1),
    () =>
      db
        .select({ key: keyMaterial.key })
        .from(keyMaterial)
        .where(inArray(keyMaterial.key, ACCOUNT_KEY_MATERIAL_KEYS))
        .limit(1),
    () => db.select({ id: vaultsTable.vaultId }).from(vaultsTable).limit(1),
    () => db.select({ id: records.recordId }).from(records).limit(1),
  ];
  for (const probe of probes) if ((await probe()).length > 0) return true;
  return false;
}

export class Vault {
  private driver: SqlDriver;
  private db: LocalDb;
  private initialized?: Promise<void>;

  constructor(driver: SqlDriver) {
    this.driver = driver;
    this.db = createLocalDb(driver);
    // Start migrating right away; callers see a failure through `ready()`.
    this.ready().catch(() => undefined);
  }

  private ready(): Promise<void> {
    this.initialized ??= migrate(this.driver).catch((error: unknown) => {
      // Let the next call retry instead of failing forever (e.g. after a lock timeout).
      this.initialized = undefined;
      throw error;
    });
    return this.initialized;
  }

  /** Run fn atomically against a Drizzle handle bound to the transaction. */
  private async transaction<T>(fn: (tx: LocalDb) => Promise<T>): Promise<T> {
    return await this.driver.transaction((tx) => fn(createLocalDb(tx)));
  }

  /**
   * Store server rows. Pending local versions they collide with move up first,
   * as in a pull (`applySync`), so no unsynced change is overwritten.
   */
  async upsertRecords(
    records: EncryptedRecordSchema[],
    { isSealed }: { isSealed?: SealCheck } = {},
  ): Promise<void> {
    await this.ready();
    if (records.length === 0) return;
    await this.transaction(async (tx) => {
      const trusted = await withoutForgedRows(records, tx, isSealed);
      await dropDeletesOfTombstones(trusted, tx);
      await rebasePendingVersions(trusted, tx);
      await upsertRecords(trusted, tx);
      await dropPurgedHistory(
        trusted.map((r) => r.recordId),
        tx,
      );
      await dropPurgedBreachChecks(trusted, tx);
    });
  }

  /** The current records of one vault, or of all vaults when `vaultId` is omitted. */
  async getAllLatest(vaultId?: string): Promise<LocalRecordVersion[]> {
    await this.ready();
    return await getAllRecordsLatest(this.db, vaultId);
  }

  /** Every record id on the device, tombstones included: its vault and whether it's deleted. */
  async getRecordHeads(): Promise<RecordHead[]> {
    await this.ready();
    return await getRecordHeads(this.db);
  }

  async getByRecordId(recordId: string): Promise<LocalRecordVersion | undefined> {
    await this.ready();
    return await getByRecordId(recordId, this.db);
  }

  /** Every version of a record, newest first, unsynced local ones included. */
  async getRecordHistory(recordId: string): Promise<LocalRecordVersion[]> {
    await this.ready();
    return await getRecordHistory(recordId, this.db);
  }

  /**
   * Write changes as new `pending` record versions and enqueue them for the
   * server, all in one transaction (a move is a create plus a delete). Throws
   * `RecordWriteError`, writing nothing, when a change doesn't fit the record.
   * Resolves the written rows. `now` dates them (default: now).
   */
  async writeLocalChanges(
    changes: readonly LocalRecordChange[],
    now = new Date().toISOString(),
  ): Promise<LocalRecordVersion[]> {
    await this.ready();
    return await this.transaction(async (tx) => {
      const written: LocalRecordVersion[] = [];
      for (const change of changes) written.push(await writeLocalChange(change, now, tx));
      return written;
    });
  }

  /**
   * Delete records for good, in one transaction (`purgeRecord`): every version
   * and unsent change goes; one the server has leaves a `purged` tombstone to
   * push. A record that isn't here or is purged already is skipped. Throws,
   * purging nothing, for a record in a vault the user may not write to: the
   * server would refuse it, and the local copy would be gone for nothing.
   */
  async purgeRecords(recordIds: readonly string[]): Promise<void> {
    await this.ready();
    const now = new Date().toISOString();
    await this.transaction(async (tx) => {
      const writable = new Set(
        (await getVaults(tx)).filter((v) => canWriteVault(v.role)).map((v) => v.vaultId),
      );
      for (const recordId of recordIds) {
        const head = await getHead(recordId, tx);
        if (head && !writable.has(head.vaultId)) {
          throw new RecordWriteError(recordId, "its vault is read-only");
        }
        await purgeRecord(recordId, now, now, tx);
      }
      await deleteBreachChecksOf(recordIds, tx);
    });
  }

  /**
   * Records in the trash (deleted, not moved or purged): their tombstones, which
   * carry the content they had, of one vault or of all of them.
   */
  async getDeletedRecords(vaultId?: string): Promise<LocalRecordVersion[]> {
    await this.ready();
    return await getDeletedRecords(this.db, vaultId);
  }

  /** Changes waiting for the server, oldest first. */
  async getPendingChanges(limit?: number): Promise<PendingChange[]> {
    await this.ready();
    return await getPendingChanges(this.db, limit);
  }

  async countPendingChanges(): Promise<number> {
    await this.ready();
    return await countPendingChanges(this.db);
  }

  /**
   * The server stored this change; `serverRow` is its copy, when it returned
   * one. Resolves false, changing nothing, when that copy isn't one a pull
   * would take (`withoutForgedRows`, `isSealed`).
   */
  async ackPendingChange(
    changeId: string,
    serverRow: EncryptedRecordSchema | null,
    { isSealed }: { isSealed?: SealCheck } = {},
  ): Promise<boolean> {
    await this.ready();
    return await this.transaction((tx) => ackPendingChange(changeId, serverRow, tx, isSealed));
  }

  /**
   * A push of this change failed. `count: false` keeps the reason without
   * counting an attempt (the next pull resolves it, e.g. stale).
   */
  async failPendingChange(
    changeId: string,
    error: string,
    options?: { count?: boolean },
  ): Promise<void> {
    await this.ready();
    await failPendingChange(changeId, error, this.db, options);
  }

  /** Stop pushing this change until `retryParkedChanges` (ADR 0001 D8). */
  async parkPendingChange(changeId: string, error: string): Promise<void> {
    await this.ready();
    await parkPendingChange(changeId, error, this.db);
  }

  /** Parked changes, oldest first, with why they were parked (`lastError`). */
  async getParkedChanges(): Promise<PendingChange[]> {
    await this.ready();
    return await getParkedChanges(this.db);
  }

  /** Parked changes, a subset of `countPendingChanges`. */
  async countParkedChanges(): Promise<number> {
    await this.ready();
    return await countParkedChanges(this.db);
  }

  async retryParkedChanges(): Promise<void> {
    await this.ready();
    await retryParkedChanges(this.db);
  }

  /**
   * Pending versions with content under an older key than their vault's
   * current one, oldest first per record: re-encrypt them before a push.
   */
  async getPendingUnderOldKeys(): Promise<LocalRecordVersion[]> {
    await this.ready();
    return await getPendingUnderOldKeys(this.db);
  }

  /**
   * Write re-encrypted copies of records as their next versions, in one
   * transaction, each only if the record's head is still `headVersion` (the
   * version it was read from): an edit made meanwhile isn't buried under the
   * old content. Resolves how many were written.
   */
  async writeReencryptedVersions(
    versions: readonly (RecordCiphertext & { headVersion: number })[],
  ): Promise<number> {
    await this.ready();
    const now = new Date().toISOString();
    return await this.transaction(async (tx) => {
      let written = 0;
      for (const { headVersion, ...ciphertext } of versions) {
        const head = await getHead(ciphertext.recordId, tx);
        if (head?.version !== headVersion || head.deleted_at !== null) continue;
        await writeLocalChange({ ...ciphertext, kind: "update" }, now, tx);
        written++;
      }
      return written;
    });
  }

  /** Swap re-encrypted ciphertexts into pending versions, atomically. */
  async replacePendingCiphertexts(versions: readonly ReencryptedVersion[]): Promise<void> {
    await this.ready();
    if (versions.length === 0) return;
    await this.transaction((tx) => replacePendingCiphertexts(versions, tx));
  }

  /**
   * vaultId → key version: rotations this device started whose synced records
   * it still has to re-encrypt (resumed after an interruption).
   */
  async getRekeyTargets(): Promise<Record<string, number>> {
    await this.ready();
    return await getRekeyTargets(this.db);
  }

  /** Remember that the vault's records are to be re-encrypted once it reaches `keyVersion`. */
  async setRekeyTarget(vaultId: string, keyVersion: number): Promise<void> {
    await this.ready();
    await setRekeyTarget(vaultId, keyVersion, this.db);
  }

  async clearRekeyTarget(vaultId: string, keyVersion: number): Promise<void> {
    await this.ready();
    await clearRekeyTarget(vaultId, keyVersion, this.db);
  }

  async getProfile(): Promise<LocalProfile | null> {
    await this.ready();
    return await getProfile(this.db);
  }

  /**
   * Store the account key wrap and the vaults (with their key wraps) together,
   * atomically. With `profile`, the profile is replaced in the same transaction.
   * `recoveryWrap` (a login's): the server's recovery wrap replaces what is
   * stored (linking drops a local vault's recovery key, ADR 0001 D9), and a pending
   * recovery is dropped: the login's key set supersedes it. A `linked` profile
   * is refused (throws, writes nothing) without one: its key set never lacks the
   * wrap (`getRecoveryWrap`).
   *
   * `vaults` null keeps the stored list. A cached vault the list leaves out
   * stays: only a sync drops vaults, behind its loss check (`applySync`).
   *
   * `recoveryWrap` drops a pending link and the vault kit too: the login took its keys
   * (ADR 0008 D4, Linking). `secretKey` (`null` deletes it) is written in the same transaction.
   */
  async setAccountKeyMaterial(
    material: AccountKeyMaterial,
    vaults: readonly MemberVault[] | null,
    {
      profile,
      recoveryWrap,
      secretKey,
    }: {
      profile?: LocalProfile;
      recoveryWrap?: RecoveryWrapSchema;
      secretKey?: SecretKey | null;
    } = {},
  ): Promise<void> {
    if (profile?.mode === "linked" && recoveryWrap === undefined)
      throw new Error("A linked profile needs its recovery wrap");
    await this.ready();
    await this.transaction(async (tx) => {
      if (profile) await replaceProfile(profile, tx);
      if (recoveryWrap !== undefined) {
        await replaceRecoveryWrap(recoveryWrap, tx);
        await clearPendingRecovery(tx);
        await clearPendingLink(tx);
        await clearVaultKit(tx);
      }
      if (secretKey !== undefined) await setSecretKey(secretKey, tx);
      await upsertAccountKey(material, tx);
      if (!vaults) return;
      await acceptVaultList(vaults, tx);
      const listed = new Set(vaults.map((v) => v.vaultId));
      const kept = (await getVaults(tx)).filter((v) => !listed.has(v.vaultId));
      await replaceVaults([...vaults, ...kept], tx);
    });
  }

  /**
   * Set up a vault that lives on this device only (ADR 0001 D2, `local`
   * profile): the profile, the account key wraps (password + recovery, with the
   * recovery verifier kept for linking later) and the personal vault, in one
   * transaction. Refuses (throws) when the device already holds a vault: that
   * one is never replaced silently. `vaultKit`: what its emergency kit says, if it names an account.
   */
  async createLocalVault(
    material: AccountKeyMaterial,
    recovery: RecoveryKeySchema,
    vaults: readonly MemberVault[],
    profile: LocalProfile & { mode: "local" },
    vaultKit?: SealedVaultKit,
  ): Promise<void> {
    await this.ready();
    await this.transaction(async (tx) => {
      if (await holdsAnyData(tx)) throw new VaultExistsError();
      await replaceProfile(profile, tx);
      await upsertAccountKey(material, tx);
      await upsertRecoveryKey(recovery, tx);
      await rememberVaults(vaults, tx);
      await replaceVaults(vaults, tx);
      if (vaultKit) await setVaultKit(vaultKit, tx);
    });
  }

  /**
   * Replace both account key wraps of a local vault, atomically (local
   * recovery, ADR 0001 D10: a new password and a new recovery key). Refuses
   * (throws) for any profile but a `local` one: a linked vault's key set is
   * the server's. Drops a pending link, never proven (ADR 0008 D4), and the now void vault kit.
   */
  async setLocalKeyMaterial(
    material: AccountKeyMaterial,
    recovery: RecoveryKeySchema,
  ): Promise<void> {
    await this.ready();
    await this.transaction(async (tx) => {
      if ((await getProfile(tx))?.mode !== "local") throw new Error("Not a local vault");
      await upsertAccountKey(material, tx);
      await upsertRecoveryKey(recovery, tx);
      await clearPendingLink(tx);
      await clearVaultKit(tx);
    });
  }

  /**
   * A local vault's link with a secret key, before its registration (ADR 0008 D4, Linking). The
   * creation's recovery wrap stays until a checked login replaces it. Refuses (throws) for any
   * profile but a `local` one.
   */
  async setPendingLink(sealed: SealedPendingLink): Promise<void> {
    await this.ready();
    await this.transaction(async (tx) => {
      if ((await getProfile(tx))?.mode !== "local") throw new Error("Not a local vault");
      await setPendingLink(sealed, tx);
    });
  }

  async getPendingLink(): Promise<SealedPendingLink | null> {
    await this.ready();
    return await getPendingLink(this.db);
  }

  async getVaultKit(): Promise<SealedVaultKit | null> {
    await this.ready();
    return await getVaultKit(this.db);
  }

  /**
   * A linked profile's password reset while offline (ADR 0001 D10 amended): the
   * new password wrap, the new recovery wrap and the pending server recovery,
   * atomically. Refuses (throws) for any profile but a `linked` one.
   */
  async setLinkedRecovery(
    material: AccountKeyMaterial,
    recoveryWrap: RecoveryWrapSchema,
    pending: SealedPendingRecovery,
  ): Promise<void> {
    await this.ready();
    await this.transaction(async (tx) => {
      if ((await getProfile(tx))?.mode !== "linked") throw new Error("Not a linked vault");
      await upsertAccountKey(material, tx);
      await replaceRecoveryWrap(recoveryWrap, tx);
      await setPendingRecovery(pending, tx);
    });
  }

  /** The recovery wrap of the account key: a local vault's, or a linked one's cached from its last login. */
  async getRecoveryWrap(): Promise<RecoveryWrapSchema | null> {
    await this.ready();
    return await getRecoveryWrap(this.db);
  }

  async getPendingRecovery(): Promise<SealedPendingRecovery | null> {
    await this.ready();
    return await getPendingRecovery(this.db);
  }

  async clearPendingRecovery(): Promise<void> {
    await this.ready();
    await clearPendingRecovery(this.db);
  }

  /** The recovery wrap + verifier of a local vault; null for a linked one (no verifier, see `getRecoveryWrap`). */
  async getRecoveryKeyMaterial(): Promise<RecoveryKeySchema | null> {
    await this.ready();
    return await getRecoveryKey(this.db);
  }

  /** The account's secret key (ADR 0008 D4); the caller wipes it. */
  async getSecretKey(): Promise<SecretKey | null> {
    await this.ready();
    return await getSecretKey(this.db);
  }

  /** `null` deletes it. */
  async setSecretKey(secretKey: SecretKey | null): Promise<void> {
    await this.ready();
    await setSecretKey(secretKey, this.db);
  }

  async getAccountKeyMaterial(): Promise<AccountKeyMaterial | null> {
    await this.ready();
    return await getAccountKey(this.db);
  }

  /**
   * Throw as `applySync` would for this vault list, without applying it: for
   * checking a pulled list before its keys are loaded into memory.
   */
  async checkVaultList(
    vaults: readonly MemberVault[],
    { allowVaultLoss = [] }: { allowVaultLoss?: readonly string[] } = {},
  ): Promise<void> {
    await this.ready();
    await checkVaultList(vaults, this.db, { allowed: new Set(allowVaultLoss) });
  }

  async getVaults(): Promise<MemberVault[]> {
    await this.ready();
    return await getVaults(this.db);
  }

  /**
   * Add a vault next to the others (created on this device, or just created
   * on the server, before the next sync lists it), or replace its row.
   */
  async saveVault(vault: MemberVault): Promise<void> {
    await this.ready();
    await this.transaction(async (tx) => {
      await rememberVaults([vault], tx);
      await upsertVault(vault, tx);
    });
  }

  /** Replace a vault's encrypted name / icon / colour. Throws for a vault that isn't here. */
  async setVaultMeta(vaultId: string, meta: EncryptedVaultMeta): Promise<void> {
    await this.ready();
    if (!(await setVaultMeta(vaultId, meta, this.db))) throw new Error(`No vault ${vaultId}`);
  }

  /**
   * Remove a vault from the device, atomically, with its records, unsent
   * changes and pull cursor (it was deleted). With `keepUnsent` (the user left
   * it) the latest unsent version of each record is kept aside first, as for a
   * revoked vault (`getRevokedVaults`). Refuses (throws) for the personal
   * vault: every profile keeps exactly one.
   */
  async removeVault(vaultId: string, { keepUnsent = false } = {}): Promise<void> {
    await this.ready();
    await this.transaction(async (tx) => {
      const vault = (await getVaults(tx)).find((v) => v.vaultId === vaultId);
      if (vault?.kind === "personal") throw new Error("The personal vault can't be removed");
      // Left, not deleted: the unsent edits stay for rescue as after a revocation.
      if (keepUnsent && vault) await keepRevokedChanges([vault], tx);
      await dropVaults([vaultId], tx);
      await deleteVaultRows([vaultId], tx);
    });
  }

  async setBiometricKeyMaterial(biometricKey: BiometricKeyMaterial): Promise<void> {
    await this.ready();
    await upsertBiometricKey(biometricKey, this.db);
  }

  async getBiometricKeyMaterial(): Promise<BiometricKeyMaterial | null> {
    await this.ready();
    return await getBiometricKey(this.db);
  }

  async clearBiometricKeyMaterial(): Promise<void> {
    await this.ready();
    await clearBiometricKey(this.db);
  }

  /** vaultId → pull cursor, for every vault synced before. */
  async getSyncCursors(): Promise<Record<string, number>> {
    await this.ready();
    return await getSyncCursors(this.db);
  }

  /**
   * Apply one pull atomically; resolves whether the vault list changed (the keys then need reloading).
   * Refusals, lost vaults, pending versions: docs/architecture/vaults-and-sync.md (Vaults and sync).
   */
  async applySync(
    { records, vaults, cursors, serverTimestamp }: SyncBatch,
    resolve?: ConflictResolver,
    {
      allowVaultLoss = [],
      isSealed,
    }: { allowVaultLoss?: readonly string[]; isSealed?: SealCheck } = {},
  ): Promise<boolean> {
    await this.ready();
    return await this.transaction(async (tx) => {
      await acceptVaultList(vaults, tx, { allowed: new Set(allowVaultLoss) });
      const cached = await getVaults(tx);
      const current = new Set(vaults.map((v) => v.vaultId));
      const lost = cached.filter((v) => !current.has(v.vaultId));
      const removed = lost.map((v) => v.vaultId);

      // Unsent edits in a vault the user lost access to stay for rescue (ADR 0001 D7).
      await keepRevokedChanges(lost, tx);
      await dropVaults(removed, tx);
      const vaultsChanged = !sameVaults(cached, vaults);
      if (vaultsChanged) await replaceVaults(vaults, tx);

      const pulled = await withoutForgedRows(
        records.filter((r) => current.has(r.vaultId)),
        tx,
        isSealed,
      );
      await dropDeletesOfTombstones(pulled, tx);
      await rebasePendingVersions(pulled, tx, { resolve, receivedAt: serverTimestamp });
      await upsertRecords(pulled, tx);
      await dropPurgedHistory(
        pulled.map((r) => r.recordId),
        tx,
      );
      await dropPurgedBreachChecks(pulled, tx);
      await setSyncCursors(
        Object.fromEntries(Object.entries(cursors).filter(([vaultId]) => current.has(vaultId))),
        tx,
      );
      return vaultsChanged;
    });
  }

  /**
   * Vaults the user lost access to while this device had unsent changes in
   * them, each with those changes (the latest version of each record), until
   * they are copied elsewhere or discarded (`discardRevokedVault`).
   */
  async getRevokedVaults(): Promise<RevokedVault[]> {
    await this.ready();
    return await getRevokedVaults(this.db);
  }

  async discardRevokedVault(vaultId: string): Promise<void> {
    await this.ready();
    await this.transaction(async (tx) => await deleteRevokedVault(vaultId, tx));
  }

  /**
   * Write `changes` (copies of a revoked vault's records into another vault)
   * and drop what was kept of the revoked vault, in one transaction: an
   * interrupted copy leaves either both or neither, never duplicates on retry.
   */
  async rescueRevokedVault(
    vaultId: string,
    changes: readonly LocalRecordChange[],
  ): Promise<LocalRecordVersion[]> {
    await this.ready();
    const now = new Date().toISOString();
    return await this.transaction(async (tx) => {
      const written: LocalRecordVersion[] = [];
      for (const change of changes) written.push(await writeLocalChange(change, now, tx));
      await deleteRevokedVault(vaultId, tx);
      return written;
    });
  }

  /** Whether this device removed `userId` from the vault (`markPeerRemoved`). */
  async isPeerRemoved(vaultId: string, userId: string): Promise<boolean> {
    await this.ready();
    return await isPeerRemoved(vaultId, userId, this.db);
  }

  /** Note (or, on a new invite, forget) that `userId` was removed from the vault. */
  async markPeerRemoved(vaultId: string, userId: string, removed = true): Promise<void> {
    await this.ready();
    await setPeerRemoved(vaultId, userId, removed, this.db);
  }

  /** The public key pinned for another user (`pinPeerKey`), if any. */
  async getPeerKey(userId: string): Promise<UserPublicKey | null> {
    await this.ready();
    return await getPeerKey(userId, this.db);
  }

  /** Remember the public key another user sealed a vault key from. */
  async pinPeerKey(userId: string, key: UserPublicKey): Promise<void> {
    await this.ready();
    await setPeerKey(userId, key, this.db);
  }

  async isBreachCheckEnabled(): Promise<boolean> {
    await this.ready();
    return await isBreachCheckEnabled(this.db);
  }

  /** Off forgets every result, atomically. */
  async setBreachCheckEnabled(enabled: boolean): Promise<void> {
    await this.ready();
    await this.transaction((tx) => setBreachCheckEnabled(enabled, tx));
  }

  async getBreachChecks(): Promise<BreachCheck[]> {
    await this.ready();
    return await getBreachChecks(this.db);
  }

  /** One version's stored result; `null` when the check is off or it wasn't checked. */
  async getBreachCheck(version: BreachCheckVersion): Promise<BreachCheck | null> {
    await this.ready();
    if (!(await isBreachCheckEnabled(this.db))) return null;
    return await getBreachCheck(version, this.db);
  }

  /**
   * Store new results and, with `current`, drop those of every other version, in
   * one transaction. Nothing is stored once the check was turned off meanwhile.
   */
  async saveBreachChecks(
    checks: readonly BreachCheck[],
    current?: readonly BreachCheckVersion[],
  ): Promise<void> {
    await this.ready();
    await this.transaction(async (tx) => {
      if (!(await isBreachCheckEnabled(tx))) return;
      await upsertBreachChecks(checks, tx);
      if (current) await retainBreachChecks(current, tx);
    });
  }

  async clear(): Promise<void> {
    await this.ready();
    await this.transaction(async (tx) => {
      await clearOutboxTable(tx);
      await clearRecordsTable(tx);
      await clearKeysTable(tx);
      await clearSyncTable(tx);
      await clearVaultsTable(tx);
      await clearKnownVaultsTable(tx);
      await clearRevokedTables(tx);
      await clearProfileTable(tx);
      await clearBreachChecks(tx);
      await clearProfileSettingsTable(tx);
    });
  }

  async destroy(): Promise<void> {
    await this.driver.destroy();
  }

  /** Close the database and delete its file (removing a profile). Unusable afterwards. */
  async deleteDatabase(): Promise<void> {
    // Let a migration still running settle first: it holds the connection.
    await this.initialized?.catch(() => undefined);
    await this.driver.deleteDatabase();
  }
}
