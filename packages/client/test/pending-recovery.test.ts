import { OpaqueServer, RegistrationRequest } from "@cloudflare/opaque-ts";
import {
  deriveOpaquePassword,
  genKey,
  OPAQUE_SERVER_IDENTITY,
  opaqueConfig,
  unwrapServerAccountKey,
  wrapAccountKeyForServer,
} from "@repo/crypto";
import type { PendingRecovery, ServerKeyWrap, UserKeySchema } from "@repo/schema";
import { toBase64 } from "@repo/util";
import { TRPCClientError } from "@trpc/client";
import { describe, expect, it, vi } from "vitest";
import { LoginThrottledError, LoginUnreachableError } from "../src/login";
import { b64ToBytes, bytesToB64 } from "../src/opaque";
import {
  finishPendingRecovery,
  RecoveryFailedError,
  type RecoveryTRPCClient,
} from "../src/recover";

const EMAIL = "alice@example.com";
const B64_32 = toBase64(new Uint8Array(32));

const pending: PendingRecovery = {
  recoveryAuthKey: B64_32,
  recoveryKeys: {
    recoveryKekSalt: B64_32,
    recoveryVerifier: B64_32,
    encryptedAccountKeyRecovery: toBase64(new Uint8Array(48)),
    accountKeyEncryptionNonceRecovery: toBase64(new Uint8Array(24)),
  },
  secretKey: null,
};

function serverError(code: string, httpStatus: number) {
  return new TRPCClientError(code, {
    result: { error: { message: code, code: -32001, data: { code, httpStatus } } },
  } as never);
}

function refusingStart(error: unknown): RecoveryTRPCClient {
  return {
    recovery: {
      startRecovery: {
        mutate: async () => {
          throw error;
        },
      },
      finishRecovery: { mutate: async () => undefined },
    },
  } as unknown as RecoveryTRPCClient;
}

/** Takes the reset with a real OPAQUE server; `sent` is what `finishRecovery` got. */
async function takingServer() {
  const ake = await opaqueConfig.ake.generateAuthKeyPair();
  const seed = Array.from(crypto.getRandomValues(new Uint8Array(opaqueConfig.hash.Nh)));
  const server = new OpaqueServer(opaqueConfig, seed, ake, OPAQUE_SERVER_IDENTITY);
  const sent: { userKeys: UserKeySchema }[] = [];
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
          };
        },
      },
      finishRecovery: {
        mutate: async (input: { userKeys: UserKeySchema }) => void sent.push(input),
      },
    },
  } as unknown as RecoveryTRPCClient;
  return { trpc, sent };
}

describe("finishPendingRecovery", () => {
  it("adds a server wrap made with the new registration's export key, then wipes it", async () => {
    const { trpc, sent } = await takingServer();
    const accountKey = genKey();
    let copy = new Uint8Array();
    const wrapForServer = vi.fn(async (exportKey: Uint8Array) => {
      copy = exportKey.slice();
      return await wrapAccountKeyForServer(exportKey, accountKey);
    });
    const opaquePassword = await deriveOpaquePassword("new password", EMAIL);

    await finishPendingRecovery(trpc, EMAIL, opaquePassword, pending, wrapForServer);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.userKeys).toMatchObject(pending.recoveryKeys);
    expect(await unwrapServerAccountKey(copy, sent[0]!.userKeys)).toEqual(accountKey);
    expect(JSON.stringify(sent)).not.toContain(toBase64(copy));
    const [exportKey] = wrapForServer.mock.calls[0]!;
    expect(exportKey.every((b) => b === 0)).toBe(true);
  });

  it("sends nothing and wipes the export key when the vault was locked meanwhile", async () => {
    const { trpc, sent } = await takingServer();
    const locked = vi.fn<(exportKey: Uint8Array) => Promise<ServerKeyWrap>>();
    locked.mockRejectedValue(new Error("SessionLockedError"));
    const opaquePassword = await deriveOpaquePassword("new password", EMAIL);

    await expect(
      finishPendingRecovery(trpc, EMAIL, opaquePassword, pending, locked),
    ).rejects.toThrow("SessionLockedError");

    expect(sent).toEqual([]);
    expect(locked.mock.calls[0]![0].every((b) => b === 0)).toBe(true);
  });

  it.each([
    ["a refused proof", serverError("UNAUTHORIZED", 401), RecoveryFailedError],
    ["throttling", serverError("TOO_MANY_REQUESTS", 429), LoginThrottledError],
    ["a failing server", serverError("INTERNAL_SERVER_ERROR", 500), LoginUnreachableError],
    ["no connection", new TRPCClientError("Failed to fetch"), LoginUnreachableError],
  ])("tells %s apart", async (_, error, expected) => {
    const opaquePassword = await deriveOpaquePassword("new password", EMAIL);

    await expect(
      finishPendingRecovery(refusingStart(error), EMAIL, opaquePassword, pending, vi.fn()),
    ).rejects.toBeInstanceOf(expected);
  });
});
