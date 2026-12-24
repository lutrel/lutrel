import {
  KE2,
  OpaqueClient,
  OpaqueServer,
  RegistrationRecord,
  RegistrationRequest,
} from "@cloudflare/opaque-ts";
import {
  deriveOpaquePassword,
  generateRecoveryKeys,
  generateSecretKey,
  genKey,
  OPAQUE_SERVER_IDENTITY,
  opaqueConfig,
  unwrapAccountKeyWithRecoveryKey,
} from "@repo/crypto";
import { opaqueKsf } from "@repo/crypto/services/opaque-ksf";
import type { UserKeySchema } from "@repo/schema";
import { toBase64 } from "@repo/util";
import { TRPCClientError } from "@trpc/client";
import { describe, expect, it } from "vitest";
import { LoginThrottledError } from "../src/login";
import { b64ToBytes, bytesToB64, opaqueInput } from "../src/opaque";
import {
  RecoveryFailedError,
  type RecoveryTRPCClient,
  RecoveryUnconfirmedError,
  recoverAccount,
} from "../src/recover";

const EMAIL = "alice@example.com";

function serverError(code: string, httpStatus: number) {
  return new TRPCClientError(code, {
    result: { error: { message: code, code: -32001, data: { code, httpStatus } } },
  } as never);
}

/** A real OPAQUE server over one account; `finish` decides what the client hears after the commit. */
async function account(finish: () => void) {
  const ake = await opaqueConfig.ake.generateAuthKeyPair();
  const seed = Array.from(crypto.getRandomValues(new Uint8Array(opaqueConfig.hash.Nh)));
  const server = new OpaqueServer(opaqueConfig, seed, ake, OPAQUE_SERVER_IDENTITY);
  const accountKey = genKey();
  const { recoveryKey, ...recoveryKeys } = await generateRecoveryKeys(accountKey);
  const committed: UserKeySchema[] = [];
  const records: string[] = [];
  const trpc = {
    recovery: {
      startRecovery: {
        mutate: async ({ registrationRequest }: { registrationRequest: string }) => {
          const bytes = b64ToBytes(registrationRequest);
          const request = RegistrationRequest.deserialize(opaqueConfig, bytes);
          const response = await server.registerInit(request, EMAIL);
          if (response instanceof Error) throw response;
          return {
            attemptId: crypto.randomUUID(),
            registrationResponse: bytesToB64(response.serialize()),
            recoveryKeys,
          };
        },
      },
      finishRecovery: {
        mutate: async ({
          userKeys,
          registrationRecord,
        }: {
          userKeys: UserKeySchema;
          registrationRecord: string;
        }) => {
          committed.push(userKeys);
          records.push(registrationRecord);
          finish();
        },
      },
    },
  } as unknown as RecoveryTRPCClient;
  /** Whether `password` (with `secretKey`) logs in to the record the recovery committed. */
  async function logsIn(password: string, secretKey?: Uint8Array): Promise<boolean> {
    const record = RegistrationRecord.deserialize(opaqueConfig, b64ToBytes(records.at(-1)!));
    const client = new OpaqueClient(opaqueConfig, opaqueKsf);
    const opaquePassword = await deriveOpaquePassword(password, EMAIL, secretKey);
    const ke1 = await client.authInit(opaqueInput(opaquePassword));
    if (ke1 instanceof Error) throw ke1;
    const init = await server.authInit(ke1, record, EMAIL, EMAIL);
    if (init instanceof Error) throw init;
    const ke2 = KE2.deserialize(opaqueConfig, init.ke2.serialize());
    return !((await client.authFinish(ke2, OPAQUE_SERVER_IDENTITY, EMAIL)) instanceof Error);
  }
  return { trpc, accountKey, oldKey: toBase64(recoveryKey), committed, logsIn };
}

function failing(error: Error) {
  return () => {
    throw error;
  };
}

describe("recoverAccount", () => {
  // ADR 0008 D7: the recovery key alone recovers, whatever key the account had.
  it("registers the new password with the new secret key, or without one", {
    timeout: 30_000,
  }, async () => {
    const { trpc, oldKey, logsIn } = await account(() => {});
    const secretKey = generateSecretKey();

    await recoverAccount(trpc, EMAIL, oldKey, "new password", genKey(), secretKey);
    expect(await logsIn("new password", secretKey)).toBe(true);
    expect(await logsIn("new password")).toBe(false);

    await recoverAccount(trpc, EMAIL, oldKey, "newer password", genKey());
    expect(await logsIn("newer password")).toBe(true);
    expect(await logsIn("newer password", secretKey)).toBe(false);
  });

  it.each([
    ["a lost reply", new TRPCClientError("Failed to fetch")],
    ["a server failing after its commit", serverError("INTERNAL_SERVER_ERROR", 500)],
  ])("leaves the caller's new key working after %s", async (_, error) => {
    const { trpc, accountKey, oldKey, committed } = await account(failing(error));
    const newKey = genKey();
    const saved = newKey.slice();

    await expect(
      recoverAccount(trpc, EMAIL, oldKey, "new password", newKey),
    ).rejects.toBeInstanceOf(RecoveryUnconfirmedError);

    // What the server committed opens with the key the user saved beforehand.
    expect(committed).toHaveLength(1);
    expect(await unwrapAccountKeyWithRecoveryKey(saved, committed[0]!)).toEqual(accountKey);
    expect(newKey).toEqual(saved);
  });

  it("hands out the recovery wrap it sends before the finish", async () => {
    const order: string[] = [];
    const { trpc, oldKey, committed } = await account(() => order.push("finish"));
    let wrap: object | undefined;

    await recoverAccount(
      trpc,
      EMAIL,
      oldKey,
      "new password",
      genKey(),
      undefined,
      (recovery: object) => {
        order.push("wrap");
        wrap = recovery;
      },
    );

    expect(order).toEqual(["wrap", "finish"]);
    expect(wrap).toBeDefined();
    expect(committed[0]).toMatchObject(wrap!);
  });

  it.each([
    ["a refusal", serverError("UNAUTHORIZED", 401), RecoveryFailedError],
    ["throttling", serverError("TOO_MANY_REQUESTS", 429), LoginThrottledError],
  ])("tells %s apart from an unknown outcome", async (_, error, expected) => {
    const { trpc, oldKey } = await account(failing(error));

    await expect(
      recoverAccount(trpc, EMAIL, oldKey, "new password", genKey()),
    ).rejects.toBeInstanceOf(expected);
  });
});
