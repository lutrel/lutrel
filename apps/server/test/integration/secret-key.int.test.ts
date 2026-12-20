import { KE1, KE2, OpaqueClient, RegistrationRecord } from "@cloudflare/opaque-ts";
import {
  deriveOpaquePassword,
  generateSecretKey,
  genKey,
  OPAQUE_SERVER_IDENTITY,
  opaqueConfig,
  opaqueKsfInThread,
  type SecretKey,
  unwrapAccountKeyWithRecoveryKey,
  unwrapServerAccountKey,
} from "@repo/crypto";
import { db, usersTable } from "@repo/db";
import { toBase64 } from "@repo/util";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type RegistrationTRPCClient,
  registerNewUser,
} from "../../../../packages/client/src/register";
import { b64ToBytes, opaqueServer } from "../../src/opaque";
import { redis } from "../../src/redis";
import { truncateAll } from "../setup/db-helpers";
import { buildTestContext } from "../setup/test-context";
import { activeKeySet, createCaller } from "./_helpers";

const email = "alice@example.com";
const password = "correct horse battery staple";

/**
 * A login played out by whoever has the server's data and its OPAQUE secrets (`opaqueServer`
 * holds the OPRF seed): no network, no throttle. Resolves the export key, or null when the
 * client's half refuses.
 */
async function offlineLogin(record: string, guess: string, secretKey?: SecretKey) {
  const client = new OpaqueClient(opaqueConfig, opaqueKsfInThread);
  const input = toBase64(await deriveOpaquePassword(guess, email, secretKey));
  const ke1 = await client.authInit(input);
  if (ke1 instanceof Error) throw ke1;
  const answer = await opaqueServer.authInit(
    KE1.deserialize(opaqueConfig, ke1.serialize()),
    RegistrationRecord.deserialize(opaqueConfig, b64ToBytes(record)),
    email,
    email,
  );
  if (answer instanceof Error) throw answer;
  const finished = await client.authFinish(
    KE2.deserialize(opaqueConfig, answer.ke2.serialize()),
    OPAQUE_SERVER_IDENTITY,
    email,
  );
  return finished instanceof Error ? null : Uint8Array.from(finished.export_key);
}

/** Registers through the real client, then takes what the server stored about the account. */
async function registerAndTakeServerData(secretKey?: SecretKey) {
  const recoveryKey = genKey();
  const trpc = createCaller(buildTestContext(undefined));
  const client = {
    register: {
      startRegistration: { mutate: trpc.register.startRegistration },
      finishRegistration: { mutate: trpc.register.finishRegistration },
    },
  } as unknown as RegistrationTRPCClient;
  await registerNewUser(client, email, password, recoveryKey, undefined, secretKey);

  const [user] = await db.select().from(usersTable);
  if (!user) throw new Error("no user");
  const keySet = await activeKeySet();
  // What the attacker is after, opened here with the recovery key they don't have.
  const accountKey = await unwrapAccountKeyWithRecoveryKey(recoveryKey, keySet);
  return { record: user.registrationRecord, keySet, accountKey };
}

beforeEach(async () => {
  await truncateAll();
  await redis.flushall();
});

describe("server data, OPRF seed and the right password (ADR 0008)", () => {
  it("don't open the account key without the secret key", async () => {
    const secretKey = generateSecretKey();
    const { record, keySet, accountKey } = await registerAndTakeServerData(secretKey);

    // No export key, so nothing to open the server's wrap with.
    expect(await offlineLogin(record, password)).toBeNull();
    expect(await offlineLogin(record, password, generateSecretKey())).toBeNull();

    const exportKey = await offlineLogin(record, password, secretKey);
    if (!exportKey) throw new Error("the secret key didn't open the record");
    expect(await unwrapServerAccountKey(exportKey, keySet)).toEqual(accountKey);
  });

  it("do open it for an account without a secret key", async () => {
    const { record, keySet, accountKey } = await registerAndTakeServerData();

    const exportKey = await offlineLogin(record, password);
    if (!exportKey) throw new Error("the password didn't open the record");
    expect(await unwrapServerAccountKey(exportKey, keySet)).toEqual(accountKey);
  });
});
