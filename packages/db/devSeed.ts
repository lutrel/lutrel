import { config } from "dotenv";

// The server env: DATABASE_URL and the OPAQUE_* / SERVER_DATA_KEY secrets.
config({ path: "../../apps/server/.env", quiet: true });

import { type AKEExportKeyPair, OpaqueClient, OpaqueServer } from "@cloudflare/opaque-ts";
import {
  opaqueConfig as cfg,
  createUserKeyPair,
  createVault,
  deriveOpaquePassword,
  encryptEmail,
  encryptRecordData,
  generateRecoveryKeys,
  genKey,
  hashEmail,
  OPAQUE_SERVER_IDENTITY,
  opaqueKsfInThread,
  unwrapVaultKey,
  wipe,
  wrapAccountKeyForServer,
} from "@repo/crypto";
import {
  type DemoSeedRecord,
  datedSeedVersion,
  demoSeed,
  edgeCaseLoginRecords,
  pushChangeBytes,
  RECORD_CRYPTO_VERSION,
  type RecordPayload,
  SEED_VAULTS,
  seedVaultIndex,
} from "@repo/schema";
import { fromBase64, fromString, toBase64 } from "@repo/util";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { reset } from "drizzle-seed";
import {
  db,
  keysTable,
  recordsTable,
  schema,
  userKeyPairsTable,
  usersTable,
  vaultMembersTable,
  vaultsTable,
} from ".";

const EMAIL = "lutrel@example.com";
const PASSWORD = "lutrel123";
// `bun devSeed.ts --edge-cases` also seeds the QA edge-case records.
const WITH_EDGE_CASES = process.argv.includes("--edge-cases");

async function seed() {
  const { OPAQUE_OPRF_SEED, OPAQUE_AKE_PRIVATE_KEY, SERVER_DATA_KEY } = process.env;
  if (!OPAQUE_OPRF_SEED || !OPAQUE_AKE_PRIVATE_KEY || !SERVER_DATA_KEY) {
    console.error(
      "OPAQUE_OPRF_SEED, OPAQUE_AKE_PRIVATE_KEY and SERVER_DATA_KEY env vars are required. Copy them from apps/server/.env (generate via bun apps/server/scripts/opaque-cf-bootstrap.ts).",
    );
    process.exit(1);
  }

  const serverKey = fromString(SERVER_DATA_KEY);

  // `reset` only truncates: the schema has to be migrated first.
  console.log("Applying migrations...");
  await migrate(db, { migrationsFolder: `${import.meta.dirname}/drizzle` });
  console.log("Resetting database...");
  await reset(db, schema);

  console.log("Registering user...");
  const akePrivBytes = fromBase64(OPAQUE_AKE_PRIVATE_KEY);
  const akePublic = cfg.ake.recoverPublicKey(akePrivBytes);
  const akeKeypair: AKEExportKeyPair = {
    private_key: Array.from(akePrivBytes),
    public_key: Array.from(akePublic.public_key),
  };
  const oprfSeed = Array.from(fromBase64(OPAQUE_OPRF_SEED));
  const opaqueServer = new OpaqueServer(cfg, oprfSeed, akeKeypair, OPAQUE_SERVER_IDENTITY);

  const client = new OpaqueClient(cfg, opaqueKsfInThread);
  const opaquePassword = await deriveOpaquePassword(PASSWORD, EMAIL);
  const req = await client.registerInit(toBase64(opaquePassword));
  wipe(opaquePassword);
  if (req instanceof Error) throw req;
  const resp = await opaqueServer.registerInit(req, EMAIL);
  if (resp instanceof Error) throw resp;
  const finished = await client.registerFinish(resp, OPAQUE_SERVER_IDENTITY, EMAIL);
  if (finished instanceof Error) throw finished;
  const registrationRecord = toBase64(Uint8Array.from(finished.record.serialize()));

  // The same code path as a client registration.
  const accountKey = genKey();
  const exportKey = Uint8Array.from(finished.export_key);
  finished.export_key.fill(0);
  const serverKeyWrap = await wrapAccountKeyForServer(exportKey, accountKey);
  wipe(exportKey);
  const { recoveryKey, ...recovery } = await generateRecoveryKeys(accountKey);
  const vaults = SEED_VAULTS.map((seedVault) => {
    const vault = createVault(accountKey, seedVault.meta);
    return { ...seedVault, vault, vaultKey: unwrapVaultKey(accountKey, vault) };
  });
  const userKeyPair = createUserKeyPair(accountKey);

  const [encryptedEmail, emailNonce, emailEncryptionKeySalt] = await encryptEmail(serverKey, EMAIL);
  const emailHash = toBase64(await hashEmail(serverKey, EMAIL));

  const [user] = await db
    .insert(usersTable)
    .values({
      encryptedEmail,
      emailNonce,
      emailEncryptionKeySalt,
      emailHash,
      registrationRecord,
    })
    .returning({ userId: usersTable.userId });

  if (!user) {
    console.error("Failed to insert user");
    process.exit(1);
  }

  const { userId } = user;
  console.log(`User created: ${userId}`);

  await db.insert(keysTable).values({ userId, ...recovery, ...serverKeyWrap });
  await db.insert(userKeyPairsTable).values({ userId, ...userKeyPair });
  for (const { vault, kind } of vaults) {
    const { vaultId, encryptedMeta, metaEncryptionNonce, ...vaultKeyWrap } = vault;
    await db
      .insert(vaultsTable)
      .values({ vaultId, ownerId: userId, kind, encryptedMeta, metaEncryptionNonce });
    await db.insert(vaultMembersTable).values({ vaultId, userId, role: "owner", ...vaultKeyWrap });
  }

  const seed: DemoSeedRecord[] = [
    ...demoSeed(),
    ...(WITH_EDGE_CASES ? edgeCaseLoginRecords : []).map(
      (data): DemoSeedRecord => ({
        vault: seedVaultIndex(data),
        versions: [{ data, daysAgo: 1 }],
      }),
    ),
  ];
  console.log(`Inserting ${seed.length} seed records...`);

  const now = Date.now();
  // A trashed record gets one more version: its tombstone, with the last content.
  const versions = seed.flatMap(({ vault, versions: history, deletedDaysAgo }) => {
    const recordId = crypto.randomUUID();
    const dated = history.map((version) => ({ ...datedSeedVersion(version, now), deleted: false }));
    if (deletedDaysAgo !== undefined) {
      const last = { data: history.at(-1)!.data, daysAgo: deletedDaysAgo };
      dated.push({ ...datedSeedVersion(last, now), data: dated.at(-1)!.data, deleted: true });
    }
    return dated.map((entry, i) => ({ ...entry, recordId, vault, version: i + 1 }));
  });
  // `seq` is the vault's write order.
  versions.sort((a, b) => a.at.localeCompare(b.at));

  const seqs = new Map<string, number>();
  const recordRows = versions.map(({ recordId, vault: index, version, data, at, deleted }) => {
    const { vault, vaultKey } = vaults[index]!;
    const { vaultId } = vault;
    const seq = (seqs.get(vaultId) ?? 0) + 1;
    seqs.set(vaultId, seq);
    const payload: RecordPayload = { schemaVersion: 1, ...data };
    const [encryptedData, encryptionNonce] = encryptRecordData(
      vaultKey,
      {
        recordId,
        vaultId,
        cryptoVersion: RECORD_CRYPTO_VERSION,
        stage: "sealed",
        version,
        keyVersion: 1,
        state: deleted ? "deleted" : "live",
      },
      JSON.stringify(payload),
    );
    const writtenAt = new Date(at);

    return {
      recordId,
      vaultId,
      userId,
      encryptedData,
      encryptionNonce,
      cryptoVersion: RECORD_CRYPTO_VERSION,
      version,
      seq,
      clientChangeId: crypto.randomUUID(),
      clientUpdatedAt: writtenAt,
      created_at: writtenAt,
      updated_at: writtenAt,
      deleted_at: deleted ? writtenAt : null,
    };
  });

  await db.insert(recordsTable).values(recordRows);
  for (const { vault, meta } of vaults) {
    const rows = recordRows.filter((row) => row.vaultId === vault.vaultId);
    await db
      .update(vaultsTable)
      .set({
        lastSeq: rows.length,
        usedBytes: rows.reduce((sum, row) => sum + pushChangeBytes(row), 0),
      })
      .where(eq(vaultsTable.vaultId, vault.vaultId));
    console.log(`  ${meta.name}: ${new Set(rows.map((row) => row.recordId)).size} records`);
  }

  console.log(
    `Done! Seeded user ${EMAIL} / ${PASSWORD} with ${seed.length} records in ${vaults.length} vaults.`,
  );
  console.log(`Recovery key (dev only): ${toBase64(recoveryKey)}`);
  process.exit(0);
}

await seed();
