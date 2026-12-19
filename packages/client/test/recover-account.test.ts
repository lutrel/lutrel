import { OpaqueServer, RegistrationRequest } from "@cloudflare/opaque-ts";
import {
  generateRecoveryKeys,
  genKey,
  OPAQUE_SERVER_IDENTITY,
  opaqueConfig,
  unwrapAccountKeyWithRecoveryKey,
} from "@repo/crypto";
import type { UserKeySchema } from "@repo/schema";
import { toBase64 } from "@repo/util";
import { TRPCClientError } from "@trpc/client";
import { describe, expect, it } from "vitest";
import { LoginThrottledError } from "../src/login";
import { b64ToBytes, bytesToB64 } from "../src/opaque";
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
        mutate: async ({ userKeys }: { userKeys: UserKeySchema }) => {
          committed.push(userKeys);
          finish();
        },
      },
    },
  } as unknown as RecoveryTRPCClient;
  return { trpc, accountKey, oldKey: toBase64(recoveryKey), committed };
}

function failing(error: Error) {
  return () => {
    throw error;
  };
}

describe("recoverAccount", () => {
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
