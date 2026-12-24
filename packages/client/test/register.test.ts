import {
  type AKEExportKeyPair,
  KE2,
  OpaqueClient,
  OpaqueServer,
  RegistrationRecord,
  RegistrationRequest,
} from "@cloudflare/opaque-ts";
import {
  deriveOpaquePassword,
  generateSecretKey,
  OPAQUE_SERVER_IDENTITY,
  opaqueConfig,
  unwrapAccountKeyWithRecoveryKey,
  unwrapServerAccountKey,
  unwrapUserPrivateKey,
  unwrapVaultKey,
} from "@repo/crypto";
import { opaqueKsf } from "@repo/crypto/services/opaque-ksf";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateAccountKeyring } from "../src/account/new-keyring";
import { b64ToBytes, bytesToB64, opaqueInput } from "../src/opaque";
import {
  RegistrationFinishFailedError,
  RegistrationStartFailedError,
  type RegistrationTRPCClient,
  RegistrationUnconfirmedError,
  registerNewUser,
} from "../src/register";

/** Copies: the registration wipes its own. */
const exportKeys = vi.hoisted(() => [] as Uint8Array[]);
/** The registration's own buffers, wiped once it is done. */
const usedExportKeys = vi.hoisted(() => [] as Uint8Array[]);
vi.mock("@repo/crypto", async (importActual) => {
  const actual = await importActual<typeof import("@repo/crypto")>();
  return {
    ...actual,
    wrapAccountKeyForServer: async (exportKey: Uint8Array, accountKey: Uint8Array) => {
      exportKeys.push(exportKey.slice());
      usedExportKeys.push(exportKey);
      return await actual.wrapAccountKeyForServer(exportKey, accountKey);
    },
  };
});
vi.mock("../src/account/new-keyring", async (importActual) => {
  const actual = await importActual<typeof import("../src/account/new-keyring")>();
  return { generateAccountKeyring: vi.fn(actual.generateAccountKeyring) };
});

type FinishInput = Parameters<
  RegistrationTRPCClient["register"]["finishRegistration"]["mutate"]
>[0];

const PASSWORD = "correct horse battery staple";
const EMAIL = "alice@example.com";
const RECOVERY_KEY = new Uint8Array(32).fill(7);

/** A fake `register` router backed by a real in-process OPAQUE server; records what finish got. */
async function fakeServer() {
  const cfg = opaqueConfig;
  const ake = await cfg.ake.generateAuthKeyPair();
  const keypair: AKEExportKeyPair = { private_key: ake.private_key, public_key: ake.public_key };
  const oprfSeed = Array.from(crypto.getRandomValues(new Uint8Array(cfg.hash.Nh)));
  const server = new OpaqueServer(cfg, oprfSeed, keypair, OPAQUE_SERVER_IDENTITY);
  const finished: FinishInput[] = [];

  const trpc = {
    register: {
      startRegistration: {
        mutate: async ({
          email,
          registrationRequest,
        }: {
          email: string;
          registrationRequest: string;
        }) => {
          const req = RegistrationRequest.deserialize(cfg, b64ToBytes(registrationRequest));
          const resp = await server.registerInit(req, email);
          if (resp instanceof Error) throw resp;
          return { registrationResponse: bytesToB64(resp.serialize()) };
        },
      },
      finishRegistration: {
        mutate: async (input: FinishInput) => {
          finished.push(input);
        },
      },
    },
  } as unknown as RegistrationTRPCClient;

  return { trpc, finished, server };
}

describe("registerNewUser", () => {
  beforeEach(() => {
    exportKeys.length = 0;
    usedExportKeys.length = 0;
    vi.mocked(generateAccountKeyring).mockClear();
  });

  it("sends a keypair and a personal vault wrapped under the account key the export key opens", async () => {
    const { trpc, finished } = await fakeServer();

    await registerNewUser(trpc, EMAIL, PASSWORD, RECOVERY_KEY.slice());

    const [input] = finished;
    if (!input) throw new Error("finishRegistration not called");
    const { userKeys, personalVault, userKeyPair } = input;

    const [exportKey] = exportKeys;
    const accountKey = await unwrapServerAccountKey(exportKey!, userKeys);
    expect(Object.keys(userKeys).filter((key) => key.startsWith("passwordKek"))).toEqual([]);
    expect(JSON.stringify(input)).not.toContain(bytesToB64(Array.from(exportKey!)));
    expect(usedExportKeys[0]!.every((b) => b === 0)).toBe(true);

    expect(userKeyPair.keyVersion).toBe(1);
    expect(unwrapUserPrivateKey(accountKey, userKeyPair)).toHaveLength(64);
    expect(unwrapVaultKey(accountKey, personalVault)).toHaveLength(32);
  });

  it("sends no keys and wipes them when the server refuses the registration", async () => {
    const { trpc, finished } = await fakeServer();
    trpc.register.startRegistration.mutate = async () => {
      throw new Error("FORBIDDEN");
    };

    await expect(registerNewUser(trpc, EMAIL, PASSWORD, RECOVERY_KEY.slice())).rejects.toThrow(
      RegistrationStartFailedError,
    );
    expect(finished).toHaveLength(0);
    const keyring = await vi.mocked(generateAccountKeyring).mock.results[0]?.value;
    expect(keyring?.accountKey).toEqual(new Uint8Array(32));
  });

  it("hands out the recovery wrap it sends before the first request", async () => {
    const { trpc, finished } = await fakeServer();
    const order: string[] = [];
    const start = trpc.register.startRegistration.mutate;
    trpc.register.startRegistration.mutate = async (input) => {
      order.push("start");
      return await start(input);
    };
    let wrap: object | undefined;

    await registerNewUser(
      trpc,
      EMAIL,
      PASSWORD,
      RECOVERY_KEY.slice(),
      undefined,
      undefined,
      (recovery) => {
        order.push("wrap");
        wrap = recovery;
      },
    );

    expect(order).toEqual(["wrap", "start"]);
    expect(wrap).toBeDefined();
    expect(finished[0]!.userKeys).toMatchObject(wrap!);
  });

  it("fails the start on a response that isn't OPAQUE's", async () => {
    const { trpc, finished } = await fakeServer();
    trpc.register.startRegistration.mutate = async () => ({
      registrationResponse: btoa("nonsense"),
    });

    await expect(
      registerNewUser(trpc, EMAIL, PASSWORD, RECOVERY_KEY.slice()),
    ).rejects.toBeInstanceOf(RegistrationStartFailedError);
    expect(finished).toHaveLength(0);
  });

  it("wipes its copy of the recovery key, not the caller's", async () => {
    const { trpc } = await fakeServer();
    const recoveryKey = RECOVERY_KEY.slice();

    await registerNewUser(trpc, EMAIL, PASSWORD, recoveryKey);

    const keyring = await vi.mocked(generateAccountKeyring).mock.results[0]?.value;
    expect(keyring?.recoveryKey).toEqual(new Uint8Array(RECOVERY_KEY.length));
    expect(keyring?.accountKey).toEqual(new Uint8Array(32));
    expect(recoveryKey).toEqual(RECOVERY_KEY);
  });

  it("leaves the saved recovery key working when the finish's reply is lost", async () => {
    const { trpc, finished } = await fakeServer();
    const commit = trpc.register.finishRegistration.mutate;
    trpc.register.finishRegistration.mutate = async (input) => {
      await commit(input);
      throw new TRPCClientError("Failed to fetch");
    };

    await expect(
      registerNewUser(trpc, EMAIL, PASSWORD, RECOVERY_KEY.slice()),
    ).rejects.toBeInstanceOf(RegistrationUnconfirmedError);

    const { userKeys } = finished[0]!;
    const accountKey = await unwrapServerAccountKey(exportKeys[0]!, userKeys);
    expect(await unwrapAccountKeyWithRecoveryKey(RECOVERY_KEY, userKeys)).toEqual(accountKey);
  });

  it("tells a refused finish apart from an unknown outcome", async () => {
    const { trpc } = await fakeServer();
    trpc.register.finishRegistration.mutate = async () => {
      throw new TRPCClientError("FORBIDDEN", {
        result: { error: { message: "FORBIDDEN", code: -32003, data: { httpStatus: 403 } } },
      } as never);
    };

    const error = await registerNewUser(trpc, EMAIL, PASSWORD, RECOVERY_KEY.slice()).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(RegistrationFinishFailedError);
    expect(error).not.toBeInstanceOf(RegistrationUnconfirmedError);
  });

  it("registers the OPAQUE password derived with the secret key (ADR 0008 D1)", {
    timeout: 30_000,
  }, async () => {
    const { trpc, finished, server } = await fakeServer();
    const secretKey = generateSecretKey();

    await registerNewUser(trpc, EMAIL, PASSWORD, RECOVERY_KEY.slice(), undefined, secretKey);

    const record = RegistrationRecord.deserialize(
      opaqueConfig,
      b64ToBytes(finished[0]!.registrationRecord),
    );
    const logsIn = async (key?: Uint8Array) => {
      const client = new OpaqueClient(opaqueConfig, opaqueKsf);
      const ke1 = await client.authInit(
        opaqueInput(await deriveOpaquePassword(PASSWORD, EMAIL, key)),
      );
      if (ke1 instanceof Error) throw ke1;
      const init = await server.authInit(ke1, record, EMAIL, EMAIL);
      if (init instanceof Error) throw init;
      const ke2 = KE2.deserialize(opaqueConfig, init.ke2.serialize());
      return !((await client.authFinish(ke2, OPAQUE_SERVER_IDENTITY, EMAIL)) instanceof Error);
    };
    expect(await logsIn(secretKey)).toBe(true);
    expect(await logsIn()).toBe(false);
  });

  it("creates a new keypair per registration", async () => {
    const { trpc, finished } = await fakeServer();

    await registerNewUser(trpc, EMAIL, PASSWORD, RECOVERY_KEY.slice());
    await registerNewUser(trpc, "bob@example.com", PASSWORD, RECOVERY_KEY.slice());

    expect(finished[0]!.userKeyPair.publicKey).not.toBe(finished[1]!.userKeyPair.publicKey);
  });
});
