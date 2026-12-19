import { type AKEExportKeyPair, OpaqueServer, RegistrationRequest } from "@cloudflare/opaque-ts";
import {
  OPAQUE_SERVER_IDENTITY,
  opaqueConfig,
  unwrapServerAccountKey,
  unwrapUserPrivateKey,
  unwrapVaultKey,
} from "@repo/crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateAccountKeyring } from "../src/account/new-keyring";
import { b64ToBytes, bytesToB64 } from "../src/opaque";
import {
  RegistrationFinishFailedError,
  RegistrationStartFailedError,
  type RegistrationTRPCClient,
  registerNewUser,
} from "../src/register";

/** Copies: the registration wipes its own. */
const exportKeys = vi.hoisted(() => [] as Uint8Array[]);
vi.mock("../src/account/new-keyring", async (importActual) => {
  const actual = await importActual<typeof import("../src/account/new-keyring")>();
  return {
    generateAccountKeyring: vi.fn(async (exportKey: Uint8Array) => {
      exportKeys.push(exportKey.slice());
      return await actual.generateAccountKeyring(exportKey);
    }),
  };
});

type FinishInput = Parameters<
  RegistrationTRPCClient["register"]["finishRegistration"]["mutate"]
>[0];

const PASSWORD = "correct horse battery staple";
const EMAIL = "alice@example.com";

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

  return { trpc, finished };
}

describe("registerNewUser", () => {
  beforeEach(() => {
    exportKeys.length = 0;
    vi.mocked(generateAccountKeyring).mockClear();
  });

  it("sends a keypair and a personal vault wrapped under the account key the export key opens", async () => {
    const { trpc, finished } = await fakeServer();

    await registerNewUser(trpc, EMAIL, PASSWORD);

    const [input] = finished;
    if (!input) throw new Error("finishRegistration not called");
    const { userKeys, personalVault, userKeyPair } = input;

    const [exportKey] = exportKeys;
    const accountKey = await unwrapServerAccountKey(exportKey!, userKeys);
    expect(Object.keys(userKeys).filter((key) => key.startsWith("passwordKek"))).toEqual([]);
    expect(JSON.stringify(input)).not.toContain(bytesToB64(Array.from(exportKey!)));
    const [used] = vi.mocked(generateAccountKeyring).mock.calls[0]!;
    expect(used.every((b) => b === 0)).toBe(true);

    expect(userKeyPair.keyVersion).toBe(1);
    expect(unwrapUserPrivateKey(accountKey, userKeyPair)).toHaveLength(64);
    expect(unwrapVaultKey(accountKey, personalVault)).toHaveLength(32);
  });

  it("derives no keys when the server refuses the registration", async () => {
    const { trpc, finished } = await fakeServer();
    trpc.register.startRegistration.mutate = async () => {
      throw new Error("FORBIDDEN");
    };

    await expect(registerNewUser(trpc, EMAIL, PASSWORD)).rejects.toThrow(
      RegistrationStartFailedError,
    );
    expect(generateAccountKeyring).not.toHaveBeenCalled();
    expect(finished).toHaveLength(0);
  });

  it("fails the start on a response that isn't OPAQUE's", async () => {
    const { trpc, finished } = await fakeServer();
    trpc.register.startRegistration.mutate = async () => ({
      registrationResponse: btoa("nonsense"),
    });

    await expect(registerNewUser(trpc, EMAIL, PASSWORD)).rejects.toBeInstanceOf(
      RegistrationStartFailedError,
    );
    expect(finished).toHaveLength(0);
  });

  it("wipes the recovery key when the server refuses the finish", async () => {
    const { trpc } = await fakeServer();
    trpc.register.finishRegistration.mutate = async () => {
      throw new Error("FORBIDDEN");
    };

    await expect(registerNewUser(trpc, EMAIL, PASSWORD)).rejects.toBeInstanceOf(
      RegistrationFinishFailedError,
    );

    const keyring = await vi.mocked(generateAccountKeyring).mock.results[0]?.value;
    expect(keyring?.recoveryKey).toEqual(new Uint8Array(keyring!.recoveryKey.length));
  });

  it("creates a new keypair per registration", async () => {
    const { trpc, finished } = await fakeServer();

    await registerNewUser(trpc, EMAIL, PASSWORD);
    await registerNewUser(trpc, "bob@example.com", PASSWORD);

    expect(finished[0]!.userKeyPair.publicKey).not.toBe(finished[1]!.userKeyPair.publicKey);
  });
});
