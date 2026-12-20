import type { SecretKey } from "@repo/crypto";
import type { AccountKeyMaterial, MemberVault } from "@repo/schema";
import { desc, eq } from "drizzle-orm";
import {
  clearAutofillEntries,
  logAutofillClearError,
  removePendingAutofillLogins,
} from "./autofill";
import type { OpenDatabase, SqlDriver } from "./driver";
import { createLocalDb, type LocalDb } from "./local-db";
import { migrate, REGISTRY_MIGRATIONS } from "./migrations";
import type { LocalProfile } from "./schema/profile-schema";
import { profiles } from "./schema/registry-tables";
import { clearLoginBundle } from "./session-persistence";
import { Vault } from "./vault";

/**
 * A platform's own store for the profiles' secret keys (ADR 0008 D4: desktop keychain, mobile
 * SecureStore). Without one, the key is kept in the profile database (web, extension).
 */
export type SecretKeyStorage = {
  load(profileId: string): Promise<SecretKey | null>;
  save(profileId: string, secretKey: SecretKey): Promise<void>;
  clear(profileId: string): Promise<void>;
};

/** A profile on this device, as the registry lists it (ADR 0001 D2). */
export type ProfileEntry = typeof profiles.$inferSelect;

/** The registry's own database. */
export const REGISTRY_DATABASE = "lutrel-profiles";

export function profileDatabaseName(profileId: string): string {
  return `lutrel-${profileId}`;
}

/** `ProfileStore.create` for a profile id the registry already lists. */
export class ProfileExistsError extends Error {
  override message = "A profile with this id already exists on this device";
}

/**
 * Not atomic across the two databases: a profile's database is written before its registry
 * row and deleted before it, so a crash leaves at worst an unlisted file (packages/store/CLAUDE.md).
 */
export class ProfileStore {
  private readonly openDatabase: OpenDatabase;
  private readonly registryDriver: SqlDriver;
  private readonly registry: LocalDb;
  private initialized?: Promise<void>;
  private readonly opened = new Map<string, Vault>();
  private readonly secretKeys?: SecretKeyStorage;

  constructor(
    openDatabase: OpenDatabase,
    {
      registryName = REGISTRY_DATABASE,
      secretKeys,
    }: { registryName?: string; secretKeys?: SecretKeyStorage } = {},
  ) {
    this.openDatabase = openDatabase;
    this.secretKeys = secretKeys;
    this.registryDriver = openDatabase(registryName);
    this.registry = createLocalDb(this.registryDriver);
  }

  private ready(): Promise<void> {
    this.initialized ??= migrate(this.registryDriver, REGISTRY_MIGRATIONS).catch(
      (error: unknown) => {
        this.initialized = undefined;
        throw error;
      },
    );
    return this.initialized;
  }

  /**
   * No registry database yet: a device that never had a profile. Reads answer without opening
   * it, so the welcome screen doesn't start SQLite (a worker + its wasm) just to list nothing.
   */
  private async neverCreated(): Promise<boolean> {
    return !this.initialized && (await this.registryDriver.exists?.()) === false;
  }

  /** Every profile, the most recently used first. */
  async list(): Promise<ProfileEntry[]> {
    if (await this.neverCreated()) return [];
    await this.ready();
    return await this.registry
      .select()
      .from(profiles)
      .orderBy(desc(profiles.lastUsedAt), desc(profiles.createdAt));
  }

  async get(profileId: string): Promise<ProfileEntry | null> {
    if (await this.neverCreated()) return null;
    await this.ready();
    const [row] = await this.registry
      .select()
      .from(profiles)
      .where(eq(profiles.profileId, profileId));
    return row ?? null;
  }

  /** The linked profile of this account, if the device has one. */
  async findByUserId(userId: string): Promise<ProfileEntry | null> {
    if (await this.neverCreated()) return null;
    await this.ready();
    const [row] = await this.registry.select().from(profiles).where(eq(profiles.userId, userId));
    return row ?? null;
  }

  /** The profile's vault, opened once and kept open. Marks the profile as last used. */
  async open(profileId: string): Promise<Vault> {
    const entry = await this.get(profileId);
    if (!entry) throw new Error(`No profile ${profileId} on this device`);
    await this.registry
      .update(profiles)
      .set({ lastUsedAt: new Date().toISOString() })
      .where(eq(profiles.profileId, profileId));
    return this.vaultOf(entry);
  }

  private vaultOf(entry: ProfileEntry): Vault {
    let vault = this.opened.get(entry.profileId);
    if (!vault) {
      vault = new Vault(this.openDatabase(entry.databaseName));
      this.opened.set(entry.profileId, vault);
    }
    return vault;
  }

  /** Close the profile's database, if it's open. Its data stays. */
  async close(profileId: string): Promise<void> {
    const vault = this.opened.get(profileId);
    if (!vault) return;
    this.opened.delete(profileId);
    await vault.destroy();
  }

  /**
   * Add a profile: a new database, filled by `init` (e.g.
   * `Vault.createLocalVault`, `Vault.setAccountKeyMaterial`), then listed.
   * When `init` throws, the database is deleted again and nothing is listed.
   * Resolves the new profile's (open) vault.
   */
  async create(
    profile: LocalProfile,
    init: (vault: Vault) => Promise<void>,
    { name = null, demo = false }: { name?: string | null; demo?: boolean } = {},
  ): Promise<{ entry: ProfileEntry; vault: Vault }> {
    if (await this.get(profile.profileId)) throw new ProfileExistsError();

    const now = new Date().toISOString();
    const entry: ProfileEntry = {
      ...profile,
      name: name?.trim() || null,
      databaseName: profileDatabaseName(profile.profileId),
      createdAt: now,
      lastUsedAt: now,
      lastExportAt: null,
      demo,
    };
    const vault = new Vault(this.openDatabase(entry.databaseName));
    try {
      await init(vault);
      await this.ready();
      await this.registry.insert(profiles).values(entry);
    } catch (e) {
      await vault.deleteDatabase().catch(() => undefined);
      throw e;
    }
    this.opened.set(entry.profileId, vault);
    return { entry, vault };
  }

  /** Mirror a changed profile row (a linked profile's email, or linking) into the registry. */
  async update(profile: LocalProfile): Promise<void> {
    await this.ready();
    await this.registry
      .update(profiles)
      .set({ mode: profile.mode, email: profile.email, userId: profile.userId })
      .where(eq(profiles.profileId, profile.profileId));
  }

  async rename(profileId: string, name: string | null): Promise<void> {
    await this.ready();
    await this.registry
      .update(profiles)
      .set({ name: name?.trim() || null })
      .where(eq(profiles.profileId, profileId));
  }

  /** Record an export of the profile's data (resets the backup reminder, ADR 0001 D12). */
  async markExported(profileId: string, at = new Date()): Promise<void> {
    await this.ready();
    await this.registry
      .update(profiles)
      .set({ lastExportAt: at.toISOString() })
      .where(eq(profiles.profileId, profileId));
  }

  /**
   * Run `fn` against the profile's vault: the open one, or one opened just for
   * this and closed afterwards. For profiles that aren't the active one (e.g.
   * counting what removing them would lose).
   */
  async withVault<T>(profileId: string, fn: (vault: Vault) => Promise<T>): Promise<T> {
    const entry = await this.get(profileId);
    if (!entry) throw new Error(`No profile ${profileId} on this device`);
    const open = this.opened.get(profileId);
    if (open) return await fn(open);

    const vault = new Vault(this.openDatabase(entry.databaseName));
    try {
      return await fn(vault);
    } finally {
      await vault.destroy();
    }
  }

  /**
   * `Vault.setAccountKeyMaterial` on the profile, with a proven `secretKey` (ADR 0008 D4, Linking
   * 3): in the same transaction where the profile database keeps it, else in the platform's store
   * first, which can't join it.
   */
  async setAccountKeyMaterial(
    profileId: string,
    material: AccountKeyMaterial,
    vaults: readonly MemberVault[] | null,
    { secretKey, ...options }: Parameters<Vault["setAccountKeyMaterial"]>[2] = {},
  ): Promise<void> {
    const inProfile = !this.secretKeys;
    if (secretKey !== undefined && !inProfile) await this.saveSecretKey(profileId, secretKey);
    await this.withVault(profileId, (vault) =>
      vault.setAccountKeyMaterial(
        material,
        vaults,
        inProfile ? { ...options, secretKey } : options,
      ),
    );
  }

  /** The profile's stored secret key (ADR 0008 D4); the caller wipes it. */
  async loadSecretKey(profileId: string): Promise<SecretKey | null> {
    if (this.secretKeys) return await this.secretKeys.load(profileId);
    return await this.withVault(profileId, (vault) => vault.getSecretKey());
  }

  /** Store the key a login proved (ADR 0008 D4, rule 1); `null` deletes the stored one. */
  async saveSecretKey(profileId: string, secretKey: SecretKey | null): Promise<void> {
    const storage = this.secretKeys;
    if (!storage) {
      await this.withVault(profileId, (vault) => vault.setSecretKey(secretKey));
      return;
    }
    if (!(await this.get(profileId))) throw new Error(`No profile ${profileId} on this device`);
    await (secretKey ? storage.save(profileId, secretKey) : storage.clear(profileId));
  }

  /**
   * Remove a profile from this device: its database file, its secret key, its persisted login,
   * autofill entries and logins created in autofill not saved yet (mobile) and its registry row.
   * For a `local` profile that is the only copy of its data: the caller confirms first.
   */
  async remove(profileId: string): Promise<void> {
    const entry = await this.get(profileId);
    if (!entry) return;

    const open = this.opened.get(profileId);
    this.opened.delete(profileId);
    // Delete through the open connection, if any: a second one could keep the file.
    await (open ? open.deleteDatabase() : this.openDatabase(entry.databaseName).deleteDatabase());
    await this.secretKeys?.clear(profileId);
    await clearLoginBundle(profileId);
    await clearAutofillEntries(profileId).catch(logAutofillClearError);
    await removePendingAutofillLogins(profileId).catch(logAutofillClearError);
    await this.registry.delete(profiles).where(eq(profiles.profileId, profileId));
  }

  /** Remove every profile (see `remove`). Resolves the removed ones. */
  async removeAll(): Promise<ProfileEntry[]> {
    const removed = await this.list();
    for (const { profileId } of removed) await this.remove(profileId);
    return removed;
  }
}
