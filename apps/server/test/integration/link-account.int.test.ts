import { generateSecretKey, genKey, type SecretKey, wipe } from "@repo/crypto";
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";
import fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { generateLocalVault } from "../../../../packages/client/src/account/create-local-vault";
import {
  type LinkTRPCClient,
  localVaultKeyring,
  registerLocalVault,
} from "../../../../packages/client/src/account/link-local-vault";
import { wrapRecovery } from "../../../../packages/client/src/recover";
import { secretsStore } from "../../../../packages/store/src/secrets-store";
import { redis } from "../../src/redis";
import { createTrpcOptions } from "../../src/trpc-options";
import { truncateAll } from "../setup/db-helpers";
import { type HttpRequest, httpTrpcClient } from "../setup/http-client";
import { putChange } from "./_helpers";

const email = "alice@example.com";
const password = "correct horse battery staple";

type Client = LinkTRPCClient & {
  record: { push: { mutate: (input: unknown) => Promise<unknown> } };
};

let app: FastifyInstance;
let trpc: Client;

beforeAll(async () => {
  app = fastify();
  await app.register(fastifyTRPCPlugin, { trpcOptions: createTrpcOptions(app.log) });
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  trpc = httpTrpcClient<Client>(url, [] as HttpRequest[]);
});

afterAll(() => app.close());

beforeEach(async () => {
  await truncateAll();
  await redis.flushall();
});

afterEach(() => secretsStore.lock());

/** A local vault whose account exists already, registered with no secret key. */
async function registeredVault() {
  const local = await generateLocalVault(password);
  wipe(local.recoveryKey);
  const keyring = localVaultKeyring(local.material, local.recovery, local.vaults);
  await registerLocalVault(trpc, email, password, keyring, local.accountKey);
  return { keyring, accountKey: local.accountKey };
}

/** Links, attaches the session it resolves and uploads a record with it. */
async function linkAndUpload(
  keyring: Awaited<ReturnType<typeof registeredVault>>["keyring"],
  accountKey: Uint8Array,
  secretKey?: SecretKey,
) {
  const linked = await registerLocalVault(
    trpc,
    email,
    password,
    keyring,
    accountKey,
    undefined,
    secretKey,
  );
  await secretsStore.unlockSession(...linked.session);
  const { vaultId } = keyring.personalVault;
  await expect(trpc.record.push.mutate({ changes: [putChange(vaultId)] })).resolves.toMatchObject({
    results: [{ status: "applied" }],
  });
  return linked;
}

describe("a link that changes an existing account's keys (real server)", () => {
  it("leaves a session the server accepts after replacing the recovery wrap", async () => {
    const { keyring, accountKey } = await registeredVault();
    const recovery = await wrapRecovery(accountKey, genKey());

    const linked = await linkAndUpload({ ...keyring, recovery }, accountKey);

    expect(linked).toMatchObject({ replacedRecovery: true, changedKeys: true });
    expect(linked.info.recoveryKeys.encryptedAccountKeyRecovery).toBe(
      recovery.encryptedAccountKeyRecovery,
    );
  });

  it("leaves a session the server accepts after turning the secret key on", async () => {
    const { keyring, accountKey } = await registeredVault();

    const linked = await linkAndUpload(keyring, accountKey, generateSecretKey());

    expect(linked).toMatchObject({ replacedRecovery: false, changedKeys: true });
  });
});
