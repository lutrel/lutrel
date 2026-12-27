import {
  ACCOUNT_EVENT_DEVICE_AAD,
  createVault,
  decryptRecordData,
  decryptVaultMeta,
  deriveSessionSecret,
  encryptRecordData,
  encryptVaultMeta,
  equalBytes,
  hkdf,
  openAnonymousSeal,
  openPendingRecovery,
  openSealedVaultKey,
  type RecordStage,
  recordCipherContext,
  recordStateOf,
  rotateVaultKey,
  type SecretKey,
  sealVaultKey,
  signHmac,
  unwrapAccountKey,
  unwrapPreviousVaultKey,
  unwrapUserPrivateKey,
  unwrapVaultKey,
  vaultKeyId,
  wipe,
  wrapAccountKey,
  wrapAccountKeyForServer,
  wrapVaultKey,
} from "@repo/crypto";
import {
  type EncryptedVaultMeta,
  type MemberKeySeal,
  type MemberVault,
  type PasswordKeySchema,
  RECORD_CRYPTO_VERSION,
  type SealedPendingRecovery,
  type ServerKeyWrap,
  type UserKeyPair,
  type UserPublicKey,
  type VaultInvitation,
  type VaultKeyUpdate,
  type VaultKeyWrap,
  type VaultMeta,
  vaultMetaSchema,
} from "@repo/schema";
import { fromBase64, toBase64 } from "@repo/util";
import type { LoginBundle, ServerSessionBundle } from "./session-persistence.types";

/** A record version's new ciphertext, and the key version it is under. */
export type RecordContent = {
  encryptedData: string;
  encryptionNonce: string;
  cryptoVersion: typeof RECORD_CRYPTO_VERSION;
  keyVersion: number;
};

/** A record version's ciphertext with the context it was encrypted in. */
export type RecordCiphertextRow = Parameters<typeof recordCipherContext>[0] & {
  encryptedData: string;
  encryptionNonce: string;
};

/**
 * A stored version: a pending one (not taken by the server yet) is a draft,
 * a synced one is the server's sealed copy.
 */
export type StoredRecordCiphertext = RecordCiphertextRow & { syncState: "synced" | "pending" };

export function recordStageOf(row: Pick<StoredRecordCiphertext, "syncState">): RecordStage {
  return row.syncState === "pending" ? "draft" : "sealed";
}

/** The context a stored version's ciphertext was encrypted in. */
export function storedRecordContext(row: StoredRecordCiphertext) {
  return recordCipherContext(row, recordStageOf(row));
}

class SessionLockedError extends Error {
  override message: string = "SessionLockedError";
}

function decodeServerSession(server: ServerSessionBundle) {
  return {
    sessionId: server.sessionId,
    authKey: fromBase64(server.authKeyB64),
    authSalt: fromBase64(server.authSaltB64),
  };
}

/** The request-signing keys of a server session, set and wiped together. */
type ServerKeys = { authKey: Uint8Array; authSalt: Uint8Array; sessionSecret?: Uint8Array };

/** The sharing keypair (ADR 0006), its private key checked against the public one on load. */
type LoadedKeyPair = { privateKey: Uint8Array; publicKey: string; keyVersion: number };

function wipeServerKeys(keys: ServerKeys) {
  wipe(keys.authKey);
  wipe(keys.authSalt);
  if (keys.sessionSecret) wipe(keys.sessionSecret);
}

class SecretsStore {
  sessionId?: string;
  private serverKeys?: ServerKeys;

  // Vault related keys (ADR 0001 D3): the account key unwraps the vault keys,
  // each vault's current key its earlier ones (`vaultKeyId` → key).
  private accountKey?: Uint8Array;
  private vaultKeys = new Map<string, Uint8Array>();
  // vaultId → the key version new records are encrypted with.
  private currentKeyVersions = new Map<string, number>();
  private personalVaultId?: string;
  private keyPair?: LoadedKeyPair;

  // The plaintext password is never kept: this is `deriveOpaquePassword`'s
  // output, for reconnecting (and getting online for a biometric enrollment).
  private opaquePassword?: Uint8Array;
  private opaquePasswordKeys?: PasswordKeySchema;
  // The secret key `opaquePassword` was derived with (null: none), so its login stores that one.
  private opaqueSecretKey: SecretKey | null = null;

  // Bumped on every lock: work started before a lock (a background server
  // connect) compares it to tell that its unlock is gone.
  private epoch = 0;
  private readonly lockListeners = new Set<() => void>();

  /**
   * Attach server auth (ADR 0001 D2): derive the request-signing key from a
   * fresh OPAQUE session (fast, HKDF only). Independent of the vault: it can
   * come before the unlock (login) or after it (reconnect).
   */
  async unlockSession(sessionId: string, sessionKey: Uint8Array, authSalt: Uint8Array) {
    const epoch = this.epoch;
    let sessionSecret: Uint8Array;
    try {
      sessionSecret = await deriveSessionSecret(sessionKey);
    } finally {
      wipe(sessionKey);
    }
    const authKey = await hkdf(sessionSecret, "sessionAuth", authSalt);
    // Locked while deriving: the caller is gone, a session must not outlive the lock.
    if (this.epoch !== epoch) {
      wipe(sessionSecret);
      wipe(authKey);
      return;
    }
    this.detachServer();
    this.sessionId = sessionId;
    this.serverKeys = { authKey, authSalt, sessionSecret };
  }

  /** Whether requests can be signed: a server session is attached. */
  get hasServerSession(): boolean {
    return this.sessionId !== undefined && this.serverKeys !== undefined;
  }

  /**
   * Drop the server session keys (the session ended or expired). The vault
   * stays unlocked: the session goes from `online` to `offline`.
   */
  detachServer() {
    this.sessionId = undefined;
    if (this.serverKeys) wipeServerKeys(this.serverKeys);
    this.serverKeys = undefined;
  }

  /**
   * Phase 2: Unwrap the account key with the password KEK (slow part: the
   * Argon2id derivation of the KEK happens before). Wipes the KEK. Throws on a
   * wrong password. Follow with `loadVaultKeys`.
   */
  unlockAccount(
    passwordKek: Uint8Array,
    encryptedAccountKeyB64: string,
    accountKeyEncryptionNonceB64: string,
  ) {
    try {
      this.setAccountKey(
        unwrapAccountKey(passwordKek, encryptedAccountKeyB64, accountKeyEncryptionNonceB64),
      );
    } finally {
      wipe(passwordKek);
    }
  }

  /**
   * Biometric / restored unlock: set the account key directly (already
   * decrypted via WebAuthn PRF or OS secure storage). No server session.
   */
  unlockWithAccountKey(accountKey: Uint8Array) {
    this.setAccountKey(accountKey);
  }

  /**
   * Unwrap the user's vault keys with the account key, replacing any loaded
   * before. Only the personal vault is required: when its wrap is missing or
   * doesn't open, or the list names a vault twice, this throws and the keys
   * loaded before stay in place. Any other vault whose wrap doesn't open is
   * left out (its records stay hidden) and returned, so one bad membership
   * row can't lock the user out of everything else.
   *
   * Each vault's earlier keys (`previousKeys`) are opened from the current one
   * down, as far as the chain opens: a broken link only hides the history
   * below it.
   *
   * @returns the ids of the vaults that were skipped
   */
  loadVaultKeys(wraps: readonly MemberVault[]): string[] {
    const accountKey = this.accountKey;
    if (!accountKey) throw new SessionLockedError();

    const personal = wraps.filter((wrap) => wrap.kind === "personal");
    if (personal.length !== 1) throw new Error("Expected exactly one personal vault");

    const keys = new Map<string, Uint8Array>();
    const current = new Map<string, number>();
    const skipped: string[] = [];
    try {
      for (const wrap of wraps) {
        if (current.has(wrap.vaultId) || skipped.includes(wrap.vaultId)) {
          throw new Error(`Duplicate vault ${wrap.vaultId}`);
        }
        let key: Uint8Array;
        try {
          key = unwrapVaultKey(accountKey, wrap);
        } catch (e) {
          if (wrap.kind === "personal") throw e;
          skipped.push(wrap.vaultId);
          continue;
        }
        keys.set(vaultKeyId(wrap.vaultId, wrap.keyVersion), key);
        current.set(wrap.vaultId, wrap.keyVersion);
        loadPreviousKeys(wrap, key, keys);
      }
    } catch (e) {
      for (const key of keys.values()) wipe(key);
      throw e;
    }

    this.wipeVaultKeys();
    this.vaultKeys = keys;
    this.currentKeyVersions = current;
    this.personalVaultId = personal[0]!.vaultId;
    return skipped;
  }

  /**
   * Unwrap the user's sharing private key with the account key and keep it with
   * its public key. Throws (leaving none loaded) when the wrap doesn't open or
   * doesn't belong to the public key: the server handed out a keypair that
   * isn't the user's, and a fingerprint shown for it would vouch for a key the
   * user doesn't hold.
   */
  loadUserKeyPair(keyPair: UserKeyPair) {
    const accountKey = this.accountKey;
    if (!accountKey) throw new SessionLockedError();
    this.wipeUserKeyPair();

    this.keyPair = {
      privateKey: unwrapUserPrivateKey(accountKey, keyPair),
      publicKey: keyPair.publicKey,
      keyVersion: keyPair.keyVersion,
    };
  }

  /** The user's own public key, as proven by the private key (for the fingerprint). */
  get userPublicKey(): string | undefined {
    return this.keyPair?.publicKey;
  }

  /** The loaded keypair's version: what members seal to, and what this user seals from. */
  get userKeyVersion(): number {
    if (!this.keyPair) throw new SessionLockedError();
    return this.keyPair.keyVersion;
  }

  /**
   * Export the account key (and the server session, when one is attached) for
   * persistence to OS secure storage. Vault keys aren't included: they're
   * re-unwrapped from the local database after a restore. Throws while the
   * vault is locked.
   */
  exportPersistableBundle(): LoginBundle {
    if (!this.accountKey) throw new SessionLockedError();

    const bundle: LoginBundle = { accountKeyB64: toBase64(this.accountKey) };
    if (this.sessionId && this.serverKeys) {
      bundle.server = {
        sessionId: this.sessionId,
        authKeyB64: toBase64(this.serverKeys.authKey),
        authSaltB64: toBase64(this.serverKeys.authSalt),
      };
    }
    return bundle;
  }

  /**
   * Restore a persisted bundle straight from key material — no OPAQUE
   * handshake, no Argon2. Sets the account key, and the server session when
   * the bundle has one (any previous one is dropped either way). Follow with
   * `loadVaultKeys` for item decryption. `sessionSecret` is intentionally not
   * restored: it is only an intermediate used to derive `authKey`.
   */
  restoreSession(bundle: LoginBundle) {
    // Decode everything first: a malformed bundle throws without touching state.
    const accountKey = fromBase64(bundle.accountKeyB64);
    const server = bundle.server && decodeServerSession(bundle.server);

    this.detachServer();
    if (server) {
      this.sessionId = server.sessionId;
      this.serverKeys = { authKey: server.authKey, authSalt: server.authSalt };
    }
    this.setAccountKey(accountKey);
  }

  /**
   * Takes over the buffer. `passwordKeys`: the password wrap this device made
   * for the same password (a change the server didn't confirm), to be stored
   * once a login with it works (ADR 0007 D3). `secretKey`: the one it was derived
   * with (ADR 0008 D4), kept as a copy.
   */
  keepOpaquePassword(
    opaquePassword: Uint8Array,
    passwordKeys?: PasswordKeySchema,
    secretKey: SecretKey | null = null,
  ) {
    if (opaquePassword === this.opaquePassword) return;
    this.clearOpaquePassword();
    this.opaquePassword = opaquePassword;
    this.opaquePasswordKeys = passwordKeys;
    this.opaqueSecretKey = secretKey?.slice() ?? null;
  }

  /**
   * A copy of the secret key kept with `opaquePassword` (null: derived without one), the caller
   * wipes it; undefined when another one is kept.
   */
  keptSecretKey(opaquePassword: Uint8Array): SecretKey | null | undefined {
    const kept = this.opaquePassword;
    if (!kept || !equalBytes(kept, opaquePassword)) return undefined;
    return this.opaqueSecretKey?.slice() ?? null;
  }

  /** The wrap kept with `opaquePassword`; none when another one is kept: it would be another password's. */
  keptPasswordKeys(opaquePassword: Uint8Array): PasswordKeySchema | undefined {
    const kept = this.opaquePassword;
    return kept && equalBytes(kept, opaquePassword) ? this.opaquePasswordKeys : undefined;
  }

  /** A copy, the caller wipes it: a lock wipes the kept one. */
  copyOpaquePassword(): Uint8Array | undefined {
    return this.opaquePassword?.slice();
  }

  get hasOpaquePassword(): boolean {
    return this.opaquePassword !== undefined;
  }

  clearOpaquePassword() {
    if (this.opaquePassword) wipe(this.opaquePassword);
    if (this.opaqueSecretKey) wipe(this.opaqueSecretKey);
    this.opaquePassword = undefined;
    this.opaquePasswordKeys = undefined;
    this.opaqueSecretKey = null;
  }

  /** The serialized `PendingRecovery` (the caller wipes it). Throws while locked or when it doesn't open. */
  openPendingRecovery(sealed: SealedPendingRecovery): Uint8Array {
    if (!this.accountKey) throw new SessionLockedError();
    return openPendingRecovery(this.accountKey, sealed);
  }

  get isVaultUnlocked(): boolean {
    return this.accountKey !== undefined && this.personalVaultId !== undefined;
  }

  /** Wipe everything: server session, account, vault and private keys, OPAQUE password. */
  lock() {
    this.detachServer();
    this.lockVault();
    this.clearOpaquePassword();
  }

  /** Calls `listener` at every vault lock; returns the unsubscribe. */
  onLock(listener: () => void): () => void {
    this.lockListeners.add(listener);
    return () => void this.lockListeners.delete(listener);
  }

  /** Changes whenever the vault is locked; see `epoch`. */
  get lockEpoch(): number {
    return this.epoch;
  }

  /** Wipe the account, vault and private keys; the server session (if any) stays. */
  lockVault() {
    this.epoch += 1;
    if (this.accountKey) wipe(this.accountKey);
    this.accountKey = undefined;
    this.wipeVaultKeys();
    this.wipeUserKeyPair();
    for (const listener of this.lockListeners) listener();
  }

  async signRequest(message: string) {
    if (!this.serverKeys) throw new SessionLockedError();
    return await signHmac(this.serverKeys.authKey, message);
  }

  /** The personal vault: where records go unless the user picks another vault. */
  get defaultVaultId(): string | undefined {
    return this.personalVaultId;
  }

  /** The key version new records of the vault are encrypted with. */
  currentKeyVersion(vaultId: string): number {
    const keyVersion = this.currentKeyVersions.get(vaultId);
    if (keyVersion === undefined) throw new SessionLockedError();
    return keyVersion;
  }

  /** A vault's key: the current one, or the one of `keyVersion`. */
  private vaultKey(vaultId: string, keyVersion = this.currentKeyVersion(vaultId)): Uint8Array {
    const key = this.vaultKeys.get(vaultKeyId(vaultId, keyVersion));
    if (!key) throw new SessionLockedError();
    return key;
  }

  /**
   * Encrypt a record payload as a draft under its vault's current key, bound
   * to the record and vault. Resolves the key version it used too.
   */
  encryptRecord(
    context: { recordId: string; vaultId: string },
    data: string,
  ): [encryptedData: string, nonce: string, keyVersion: number] {
    const keyVersion = this.currentKeyVersion(context.vaultId);
    return [...this.encryptDraft(context, keyVersion, data), keyVersion];
  }

  /** A draft's AAD binds record and vault only: version and state aren't part of it. */
  private encryptDraft(
    { recordId, vaultId }: { recordId: string; vaultId: string },
    keyVersion: number,
    data: string | Uint8Array,
  ): [encryptedData: string, nonce: string] {
    const draft = {
      recordId,
      vaultId,
      cryptoVersion: RECORD_CRYPTO_VERSION,
      version: 0,
      keyVersion,
    };
    return encryptRecordData(
      this.vaultKey(vaultId, keyVersion),
      recordCipherContext(draft, "draft"),
      data,
    );
  }

  /** Decrypt a record version with the vault key it was encrypted with, in the context it was stored in. */
  decryptRecord(row: StoredRecordCiphertext): Uint8Array {
    return decryptRecordData(
      this.vaultKey(row.vaultId, row.keyVersion),
      storedRecordContext(row),
      row.encryptedData,
      row.encryptionNonce,
    );
  }

  /**
   * A stored version's content as a draft: a tombstone written here takes its
   * head's content, which a sealed head binds to the head's own slot. Under
   * the head's own key, so a delete never waits for a newer key (sealing moves
   * it to the current one). Null when the row doesn't open (or its key isn't
   * loaded).
   */
  redraftRecord(row: StoredRecordCiphertext): RecordContent | null {
    let plaintext: Uint8Array;
    try {
      plaintext = this.decryptRecord(row);
    } catch {
      return null;
    }
    const [encryptedData, encryptionNonce] = this.encryptDraft(row, row.keyVersion, plaintext);
    return {
      encryptedData,
      encryptionNonce,
      cryptoVersion: RECORD_CRYPTO_VERSION,
      keyVersion: row.keyVersion,
    };
  }

  /**
   * A pending version (a draft) sealed for the server: its content under the
   * vault's current key, bound to its version and state.
   * A purge seals empty content, so it proves a vault member wrote it, and so
   * does a tombstone whose content doesn't open (it was unreadable already).
   * Null for live content that doesn't open (the server takes sealed versions
   * only). Throws when a key it needs isn't loaded.
   */
  sealRecord(row: RecordCiphertextRow): RecordContent | null {
    const keyVersion = this.currentKeyVersion(row.vaultId);
    const key = this.vaultKey(row.vaultId, keyVersion);
    const context = {
      ...recordCipherContext(row, "sealed"),
      cryptoVersion: RECORD_CRYPTO_VERSION,
      keyVersion,
    };
    let plaintext: Uint8Array | null = new Uint8Array();
    if (context.state !== "purged") {
      plaintext = this.openDraftRecord(row);
      if (!plaintext) {
        if (context.state === "live") return null;
        plaintext = new Uint8Array();
      }
    }
    const [encryptedData, encryptionNonce] = encryptRecordData(key, context, plaintext);
    return { encryptedData, encryptionNonce, cryptoVersion: RECORD_CRYPTO_VERSION, keyVersion };
  }

  /** A draft's plaintext; null when it doesn't open. Throws when its key isn't loaded. */
  private openDraftRecord(row: RecordCiphertextRow): Uint8Array | null {
    const draftKey = this.vaultKey(row.vaultId, row.keyVersion);
    try {
      return decryptRecordData(
        draftKey,
        recordCipherContext(row, "draft"),
        row.encryptedData,
        row.encryptionNonce,
      );
    } catch {
      return null;
    }
  }

  /** A sealed row's plaintext; null when it doesn't open or its key isn't loaded. */
  private openSealedRecord(row: RecordCiphertextRow): Uint8Array | null {
    try {
      const key = this.vaultKey(row.vaultId, row.keyVersion);
      return decryptRecordData(
        key,
        recordCipherContext(row, "sealed"),
        row.encryptedData,
        row.encryptionNonce,
      );
    } catch {
      return null;
    }
  }

  /** Whether the key a stored row is encrypted with is loaded (`decryptRecord` would get it). */
  hasRecordKey(row: Pick<StoredRecordCiphertext, "vaultId" | "keyVersion">): boolean {
    return this.vaultKeys.has(vaultKeyId(row.vaultId, row.keyVersion));
  }

  /**
   * Whether a row from the server was sealed by a vault member for the slot,
   * key version and state it claims (a purge: with empty content). Anything
   * else is the server's word only. False too when its key isn't loaded.
   */
  isSealedRow(row: RecordCiphertextRow): boolean {
    const plaintext = this.openSealedRecord(row);
    if (!plaintext) return false;
    return recordStateOf(row) !== "purged" || plaintext.length === 0;
  }

  /**
   * Whether a sealed row from the server holds what a pending draft does: a
   * retried push is answered with the copy an earlier try stored, sealed
   * then. A purge holds nothing, so any sealed purge matches one.
   */
  sameRecordContent(sealed: RecordCiphertextRow, draft: RecordCiphertextRow): boolean {
    const stored = this.openSealedRecord(sealed);
    if (!stored || recordStateOf(sealed) !== recordStateOf(draft)) return false;
    if (recordStateOf(draft) === "purged") return stored.length === 0;
    let pending: Uint8Array | null;
    try {
      pending = this.openDraftRecord(draft);
    } catch {
      return false;
    }
    return (
      !!pending && pending.length === stored.length && pending.every((b, i) => b === stored[i])
    );
  }

  /** Copies of every vault key (`vaultKeyId` → key), for the decrypt worker. */
  exportVaultKeysForWorker(): Map<string, Uint8Array> {
    if (this.vaultKeys.size === 0) throw new SessionLockedError();
    return new Map([...this.vaultKeys].map(([vaultId, key]) => [vaultId, key.slice()]));
  }

  /** Throws when the metadata doesn't open with the vault's key or isn't valid. */
  decryptVaultMeta(vault: Pick<MemberVault, "vaultId"> & EncryptedVaultMeta): VaultMeta {
    return vaultMetaSchema.parse(
      decryptVaultMeta(this.vaultKey(vault.vaultId), vault.vaultId, vault),
    );
  }

  encryptVaultMeta(vaultId: string, meta: VaultMeta): EncryptedVaultMeta {
    return encryptVaultMeta(this.vaultKey(vaultId), vaultId, meta);
  }

  /**
   * A rotation of the vault's key (`vault.rotateKey`): the next key version,
   * the current key wrapped under it and the metadata re-encrypted. The new
   * key is loaded with the vault list it ends up in (`loadVaultKeys`).
   */
  async rotateVaultKey(
    vault: Pick<MemberVault, "vaultId" | "kind"> & EncryptedVaultMeta,
    members: readonly { userId: string; publicKey: UserPublicKey }[] = [],
  ) {
    const accountKey = this.accountKey;
    if (!accountKey) throw new SessionLockedError();
    const personal = vault.kind === "personal" || vault.vaultId === this.personalVaultId;
    if (personal && members.length > 0) {
      throw new Error("The personal vault's key is never sealed to anyone else");
    }
    const keyVersion = this.currentKeyVersion(vault.vaultId);
    const rotated = rotateVaultKey(
      accountKey,
      this.vaultKey(vault.vaultId, keyVersion),
      vault.vaultId,
      keyVersion,
      this.decryptVaultMeta(vault),
    );
    // Every other member gets the new key sealed to them (ADR 0001 D7).
    const memberKeys: MemberKeySeal[] = [];
    if (members.length > 0) {
      const newKey = unwrapVaultKey(accountKey, rotated);
      try {
        for (const { userId, publicKey } of members) {
          memberKeys.push({
            userId,
            recipientKeyVersion: publicKey.keyVersion,
            sealedVaultKey: await this.seal(publicKey.publicKey, newKey, rotated),
          });
        }
      } finally {
        wipe(newKey);
      }
    }
    return { ...rotated, memberKeys };
  }

  /**
   * The vault's current key sealed to an invitee's public key, from this
   * user's keypair (`vault.invite`). Resolves the key version sealed.
   */
  async sealVaultKeyTo(
    vaultId: string,
    recipient: UserPublicKey,
  ): Promise<{ sealedVaultKey: string; keyVersion: number }> {
    const keyVersion = this.currentKeyVersion(vaultId);
    const sealedVaultKey = await this.seal(
      recipient.publicKey,
      this.vaultKey(vaultId, keyVersion),
      { vaultId, keyVersion },
    );
    return { sealedVaultKey, keyVersion };
  }

  /**
   * Open an invite (ADR 0001 D7): the vault key sealed to this user by the
   * inviter's keypair, and the vault's metadata it decrypts. Resolves this
   * user's own wrap of the key, for `vault.acceptKey`; the key itself isn't
   * kept (the vault list after accepting loads it). Throws when the box
   * doesn't open from the sender's key, isn't sealed to this keypair, or the
   * metadata doesn't open with it.
   */
  async openInvitation(
    invitation: VaultInvitation,
  ): Promise<{ meta: VaultMeta; wrap: VaultKeyWrap }> {
    const accountKey = this.accountKey;
    if (!accountKey) throw new SessionLockedError();
    const { vaultId, keyVersion } = invitation;
    const vaultKey = await this.openSealed(invitation, vaultId, keyVersion);
    try {
      const meta = vaultMetaSchema.parse(decryptVaultMeta(vaultKey, vaultId, invitation));
      return { meta, wrap: wrapVaultKey(accountKey, vaultKey, vaultId, keyVersion) };
    } finally {
      wipe(vaultKey);
    }
  }

  /**
   * Open a newer key of a vault this user is a member of (sealed to them after
   * someone else's rotation) and check it is that vault's: walking its links
   * down must reach the key this user holds now, which only a member could
   * have chained. Resolves this user's own wrap of it, for `vault.acceptKey`.
   * Throws when it doesn't open from the sender's key or the chain doesn't
   * lead to the held key.
   */
  async openKeyUpdate(update: VaultKeyUpdate): Promise<VaultKeyWrap> {
    const accountKey = this.accountKey;
    if (!accountKey) throw new SessionLockedError();
    const { vaultId, keyVersion } = update;
    const heldVersion = this.currentKeyVersion(vaultId);
    if (keyVersion <= heldVersion) throw new Error("Not a newer key");
    const held = this.vaultKey(vaultId, heldVersion);

    const newKey = await this.openSealed(update, vaultId, keyVersion);
    const links = new Map(update.links.map((link) => [link.keyVersion, link]));
    let key = newKey;
    try {
      for (let version = keyVersion - 1; version >= heldVersion; version--) {
        const link = links.get(version);
        if (!link) throw new Error(`Key ${vaultId}/${version} missing from the chain`);
        const older = unwrapPreviousVaultKey(key, vaultId, link);
        if (key !== newKey) wipe(key);
        key = older;
      }
      if (!equalBytes(key, held)) throw new Error("The new key doesn't lead to the held one");
      return wrapVaultKey(accountKey, newKey, vaultId, keyVersion);
    } finally {
      if (key !== newKey) wipe(key);
      wipe(newKey);
    }
  }

  /**
   * Decrypt the metadata and records of a vault whose key isn't loaded (one
   * the user lost access to, kept for rescuing unsent changes) with its cached
   * wrap and chain. The keys are wiped afterwards. Metadata or a row that
   * doesn't open resolves `null`; a wrap that doesn't open throws.
   */
  decryptWithWrap(
    vault: MemberVault,
    rows: readonly StoredRecordCiphertext[],
  ): { meta: VaultMeta | null; rows: (Uint8Array | null)[] } {
    const accountKey = this.accountKey;
    if (!accountKey) throw new SessionLockedError();
    const keys = new Map<string, Uint8Array>();
    try {
      const key = unwrapVaultKey(accountKey, vault);
      keys.set(vaultKeyId(vault.vaultId, vault.keyVersion), key);
      loadPreviousKeys(vault, key, keys);
      const parsed = (() => {
        try {
          return vaultMetaSchema.parse(decryptVaultMeta(key, vault.vaultId, vault));
        } catch {
          return null;
        }
      })();
      const opened = rows.map((row) => {
        const rowKey = keys.get(vaultKeyId(row.vaultId, row.keyVersion));
        if (!rowKey) return null;
        try {
          return decryptRecordData(
            rowKey,
            storedRecordContext(row),
            row.encryptedData,
            row.encryptionNonce,
          );
        } catch {
          return null;
        }
      });
      return { meta: parsed, rows: opened };
    } finally {
      for (const key of keys.values()) wipe(key);
    }
  }

  private async seal(
    recipientPublicKey: string,
    vaultKey: Uint8Array,
    { vaultId, keyVersion }: { vaultId: string; keyVersion: number },
  ): Promise<string> {
    if (!this.keyPair) throw new SessionLockedError();
    return await sealVaultKey(this.keyPair, recipientPublicKey, vaultKey, vaultId, keyVersion);
  }

  private async openSealed(
    box: { sealedVaultKey: string; recipientKeyVersion: number; sender: UserPublicKey },
    vaultId: string,
    keyVersion: number,
  ): Promise<Uint8Array> {
    if (!this.keyPair) throw new SessionLockedError();
    if (box.recipientKeyVersion !== this.keyPair.keyVersion) {
      throw new Error("Sealed to another keypair");
    }
    return await openSealedVaultKey(
      this.keyPair,
      box.sender.publicKey,
      box.sealedVaultKey,
      vaultId,
      keyVersion,
    );
  }

  /**
   * The device name of an account event, sealed to this user's keypair by the
   * server. Null when it is sealed to another keypair version or doesn't open.
   */
  async openAccountEventDeviceName(sealed: string, keyVersion: number): Promise<string | null> {
    if (!this.keyPair) throw new SessionLockedError();
    if (keyVersion !== this.keyPair.keyVersion) return null;
    try {
      const name = await openAnonymousSeal(this.keyPair, sealed, ACCOUNT_EVENT_DEVICE_AAD);
      return new TextDecoder().decode(name);
    } catch {
      return null;
    }
  }

  /**
   * A new vault for `vault.create`: fresh id and key, wrapped under the account
   * key. Its key is loaded with the vault list after the next sync.
   */
  createVault(meta: VaultMeta): ReturnType<typeof createVault> {
    if (!this.accountKey) throw new SessionLockedError();
    return createVault(this.accountKey, meta);
  }

  /** A copy of the account key, for biometric enrollment. The caller wipes it. */
  exportAccountKey(): Uint8Array {
    if (!this.accountKey) throw new SessionLockedError();
    return this.accountKey.slice();
  }

  /**
   * Re-encrypt the in-memory account key under a new password KEK (password
   * change, a wrap raised to the Argon2 floor). The plaintext key never leaves memory; only the
   * returned ciphertext is persisted. Vault keys are unaffected. Caller is
   * responsible for wiping `passwordKek` afterwards.
   */
  rewrapAccountKey(passwordKek: Uint8Array): [encryptedAccountKey: string, nonce: string] {
    if (!this.accountKey) throw new SessionLockedError();
    return wrapAccountKey(passwordKek, this.accountKey);
  }

  /** The server's wrap of the account key (ADR 0007). The caller wipes `exportKey`. */
  async wrapAccountKeyForServer(exportKey: Uint8Array): Promise<ServerKeyWrap> {
    // A copy: a lock meanwhile zeroes the kept one, and a wrap of zeros would be uploaded.
    const accountKey = this.exportAccountKey();
    try {
      return await wrapAccountKeyForServer(exportKey, accountKey);
    } finally {
      wipe(accountKey);
    }
  }

  /** Replace the account key, wiping the previous buffer (unless it is the same one). */
  private setAccountKey(accountKey: Uint8Array) {
    if (this.accountKey && this.accountKey !== accountKey) wipe(this.accountKey);
    this.accountKey = accountKey;
  }

  private wipeVaultKeys() {
    for (const key of this.vaultKeys.values()) wipe(key);
    this.vaultKeys = new Map();
    this.currentKeyVersions = new Map();
    this.personalVaultId = undefined;
  }

  private wipeUserKeyPair() {
    if (this.keyPair) wipe(this.keyPair.privateKey);
    this.keyPair = undefined;
  }
}

/**
 * Open a vault's earlier keys into `keys`, each with the key one version
 * above it, from the newest down. Stops at the first link that is missing or
 * doesn't open: the keys below it stay unknown.
 */
function loadPreviousKeys(
  vault: Pick<MemberVault, "vaultId" | "keyVersion" | "previousKeys">,
  currentKey: Uint8Array,
  keys: Map<string, Uint8Array>,
) {
  const links = new Map(vault.previousKeys.map((link) => [link.keyVersion, link]));
  let newer = currentKey;
  for (let keyVersion = vault.keyVersion - 1; keyVersion >= 1; keyVersion--) {
    const link = links.get(keyVersion);
    if (!link) return;
    try {
      newer = unwrapPreviousVaultKey(newer, vault.vaultId, link);
    } catch {
      return;
    }
    keys.set(vaultKeyId(vault.vaultId, keyVersion), newer);
  }
}

export const secretsStore = new SecretsStore();
