import { randomBytes } from "node:crypto";
import type { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getClient, insertUser, truncateAll } from "../setup/db-helpers";

const UNIQUE_VIOLATION = "23505";

// Real sizes of a sharing keypair (ADR 0006): X-Wing + X25519 public key, 64-byte private key wrapped.
const keyPairRow = (userId: string, publicKey = randomBytes(1248).toString("base64")) => [
  userId,
  1,
  publicKey,
  randomBytes(80).toString("base64"),
  randomBytes(24).toString("base64"),
];

const insertKeyPair = (client: Client, row: unknown[]) =>
  client.query(
    `INSERT INTO "user_key_pairs" ("userId", "keyVersion", "publicKey", "encryptedPrivateKey", "privateKeyEncryptionNonce")
     VALUES ($1, $2, $3, $4, $5)`,
    row,
  );

describe("user_key_pairs unique constraints", () => {
  let client: Client;

  beforeAll(async () => {
    client = await getClient();
  });

  afterAll(async () => {
    await client.end();
  });

  beforeEach(async () => {
    await truncateAll(client);
  });

  it("indexes a full-size public key and refuses it a second time", async () => {
    const userA = await insertUser(client);
    const userB = await insertUser(client);
    const row = keyPairRow(userA.userId);
    expect(row[2]).toHaveLength(1664);

    await expect(insertKeyPair(client, row)).resolves.toBeDefined();
    await expect(
      insertKeyPair(client, keyPairRow(userB.userId, row[2] as string)),
    ).rejects.toMatchObject({ code: UNIQUE_VIOLATION });
    await expect(insertKeyPair(client, keyPairRow(userB.userId))).resolves.toBeDefined();
  });
});
