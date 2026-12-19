import { Client } from "pg";

export async function getClient(): Promise<Client> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  return client;
}

export async function truncateAll(client: Client): Promise<void> {
  await client.query(
    'TRUNCATE "users", "keys", "records", "vaults", "vault_members", "vault_key_links", "user_key_pairs", "user_totp", "user_backup_codes" RESTART IDENTITY CASCADE',
  );
}

export function makeUserRow(overrides: Partial<UserRow> = {}): UserRow {
  const uniq = crypto.randomUUID();
  return {
    userId: crypto.randomUUID(),
    encryptedEmail: `enc-email-${uniq}`,
    emailNonce: `enc-email-nonce-${uniq}`,
    emailEncryptionKeySalt: `enc-email-salt-${uniq}`,
    emailHash: `email-hash-${uniq}`,
    registrationRecord: `reg-record-${uniq}`,
    ...overrides,
  };
}

export async function insertUser(
  client: Client,
  overrides: Partial<UserRow> = {},
): Promise<UserRow> {
  const row = makeUserRow(overrides);
  await insertUserRow(client, row);
  return row;
}

export async function insertUserRow(client: Client, row: UserRow): Promise<void> {
  await client.query(
    `INSERT INTO "users" ("userId", "encryptedEmail", "emailNonce", "emailEncryptionKeySalt", "emailHash", "registrationRecord")
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      row.userId,
      row.encryptedEmail,
      row.emailNonce,
      row.emailEncryptionKeySalt,
      row.emailHash,
      row.registrationRecord,
    ],
  );
}

export function makeKeyRow(userId: string, overrides: Partial<KeyRow> = {}): KeyRow {
  const uniq = crypto.randomUUID();
  return {
    keySetId: crypto.randomUUID(),
    userId,
    recoveryKekSalt: `rec-kek-salt-${uniq}`,
    encryptedAccountKey: `enc-ak-${uniq}`,
    accountKeyEncryptionNonce: `ak-nonce-${uniq}`,
    encryptedAccountKeyRecovery: `enc-ak-rec-${uniq}`,
    accountKeyEncryptionNonceRecovery: `ak-rec-nonce-${uniq}`,
    recoveryVerifier: `rec-verifier-${uniq}`,
    ...overrides,
  };
}

export async function insertKey(
  client: Client,
  userId: string,
  overrides: Partial<KeyRow> = {},
): Promise<KeyRow> {
  const row = makeKeyRow(userId, overrides);
  await insertKeyRow(client, row);
  return row;
}

export async function insertKeyRow(client: Client, row: KeyRow): Promise<void> {
  await client.query(
    `INSERT INTO "keys" ("keySetId", "userId", "recoveryKekSalt",
                        "encryptedAccountKey", "accountKeyEncryptionNonce",
                        "encryptedAccountKeyRecovery", "accountKeyEncryptionNonceRecovery",
                        "recoveryVerifier")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      row.keySetId,
      row.userId,
      row.recoveryKekSalt,
      row.encryptedAccountKey,
      row.accountKeyEncryptionNonce,
      row.encryptedAccountKeyRecovery,
      row.accountKeyEncryptionNonceRecovery,
      row.recoveryVerifier,
    ],
  );
}

export function makeRecordRow(userId: string, overrides: Partial<RecordRow> = {}): RecordRow {
  const uniq = crypto.randomUUID();
  return {
    rowId: crypto.randomUUID(),
    recordId: `record-${uniq}`,
    vaultId: crypto.randomUUID(),
    userId,
    encryptedData: `enc-data-${uniq}`,
    encryptionNonce: `enc-nonce-${uniq}`,
    cryptoVersion: 1,
    version: 1,
    seq: 1,
    clientChangeId: crypto.randomUUID(),
    clientUpdatedAt: new Date(),
    ...overrides,
  };
}

/**
 * Insert a record; without a `vaultId` override it goes into a new vault of
 * `userId`. Without a `seq` override it takes the vault's next one, as the
 * server does (1 for a vault that doesn't exist, for FK tests).
 */
export async function insertRecord(
  client: Client,
  userId: string,
  overrides: Partial<RecordRow> = {},
): Promise<RecordRow> {
  const vaultId = overrides.vaultId ?? (await insertVault(client, userId, "shared"));
  const seq = overrides.seq ?? (await nextVaultSeq(client, vaultId));
  const row = makeRecordRow(userId, { ...overrides, vaultId, seq });
  await client.query(
    `INSERT INTO "records" ("rowId", "recordId", "vaultId", "userId", "encryptedData", "encryptionNonce",
                           "cryptoVersion", "version", "seq", "clientChangeId", "clientUpdatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      row.rowId,
      row.recordId,
      row.vaultId,
      row.userId,
      row.encryptedData,
      row.encryptionNonce,
      row.cryptoVersion,
      row.version,
      row.seq,
      row.clientChangeId,
      row.clientUpdatedAt,
    ],
  );
  return row;
}

async function nextVaultSeq(client: Client, vaultId: string): Promise<number> {
  const { rows } = await client.query<{ lastSeq: string }>(
    `UPDATE "vaults" SET "lastSeq" = "lastSeq" + 1 WHERE "vaultId" = $1 RETURNING "lastSeq"`,
    [vaultId],
  );
  return rows[0] ? Number(rows[0].lastSeq) : 1;
}

export type UserRow = {
  userId: string;
  encryptedEmail: string;
  emailNonce: string;
  emailEncryptionKeySalt: string;
  emailHash: string;
  registrationRecord: string;
};

export type KeyRow = {
  keySetId: string;
  userId: string;
  recoveryKekSalt: string;
  encryptedAccountKey: string;
  accountKeyEncryptionNonce: string;
  encryptedAccountKeyRecovery: string;
  accountKeyEncryptionNonceRecovery: string;
  recoveryVerifier: string;
};

export type RecordRow = {
  rowId: string;
  recordId: string;
  vaultId: string;
  userId: string;
  encryptedData: string;
  encryptionNonce: string;
  cryptoVersion: number;
  version: number;
  seq: number;
  clientChangeId: string;
  clientUpdatedAt: Date;
};

export async function insertVault(
  client: Client,
  ownerId: string,
  kind: "personal" | "shared" = "personal",
): Promise<string> {
  const vaultId = crypto.randomUUID();
  await client.query(
    `INSERT INTO "vaults" ("vaultId", "ownerId", "kind", "encryptedMeta", "metaEncryptionNonce")
     VALUES ($1, $2, $3, $4, $5)`,
    [vaultId, ownerId, kind, `enc-meta-${vaultId}`, `meta-nonce-${vaultId}`],
  );
  return vaultId;
}

export async function insertVaultMember(
  client: Client,
  vaultId: string,
  userId: string,
  role = "owner",
): Promise<void> {
  const uniq = crypto.randomUUID();
  await client.query(
    `INSERT INTO "vault_members" ("vaultId", "userId", "role", "keyVersion",
                                  "encryptedVaultKey", "vaultKeyEncryptionNonce")
     VALUES ($1, $2, $3, 1, $4, $5)`,
    [vaultId, userId, role, `enc-vault-key-${uniq}`, `vault-key-nonce-${uniq}`],
  );
}
