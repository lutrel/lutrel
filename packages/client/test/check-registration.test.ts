import {
  type AKEExportKeyPair,
  ExpectedAuthResult,
  KE1,
  KE3,
  OpaqueServer,
  RegistrationRecord,
  RegistrationRequest,
} from "@cloudflare/opaque-ts";
import { generateSecretKey, genKey, OPAQUE_SERVER_IDENTITY, opaqueConfig } from "@repo/crypto";
import { secretsStore } from "@repo/store";
import { TRPCClientError } from "@trpc/client";
import { describe, expect, it, vi } from "vitest";
import type { LoginTRPCClient } from "../src/login";
import { b64ToBytes, bytesToB64 } from "../src/opaque";
import { checkRegistration, type RegistrationTRPCClient, registerNewUser } from "../src/register";
import { SUCCESS } from "./fixtures/login-answers";

type FinishInput = Parameters<
  RegistrationTRPCClient["register"]["finishRegistration"]["mutate"]
>[0];

const PASSWORD = "correct horse battery staple";
const EMAIL = "alice@example.com";

/**
 * A real in-process OPAQUE server for one email that, like ours, answers a second registration
 * like the first and keeps only the first.
 */
async function fakeServer({ twoFactor = false } = {}) {
  const cfg = opaqueConfig;
  const ake = await cfg.ake.generateAuthKeyPair();
  const keypair: AKEExportKeyPair = { private_key: ake.private_key, public_key: ake.public_key };
  const oprfSeed = Array.from(crypto.getRandomValues(new Uint8Array(cfg.hash.Nh)));
  const server = new OpaqueServer(cfg, oprfSeed, keypair, OPAQUE_SERVER_IDENTITY);
  let account: FinishInput | undefined;
  let expected = "";
  const state: { startError?: Error } = {};
  const logout = vi.fn(async () => ({}));

  const trpc = {
    register: {
      startRegistration: {
        mutate: async ({ registrationRequest }: { registrationRequest: string }) => {
          const req = RegistrationRequest.deserialize(cfg, b64ToBytes(registrationRequest));
          const resp = await server.registerInit(req, EMAIL);
          if (resp instanceof Error) throw resp;
          return { registrationResponse: bytesToB64(resp.serialize()) };
        },
      },
      finishRegistration: {
        mutate: async (input: FinishInput) => {
          account ??= input;
        },
      },
    },
    login: {
      startLogin: {
        mutate: async ({ startLoginRequest }: { startLoginRequest: string }) => {
          if (state.startError) throw state.startError;
          const ke1 = KE1.deserialize(cfg, b64ToBytes(startLoginRequest));
          const record = RegistrationRecord.deserialize(
            cfg,
            b64ToBytes(account!.registrationRecord),
          );
          const init = await server.authInit(ke1, record, EMAIL, EMAIL);
          if (init instanceof Error) throw init;
          expected = bytesToB64(init.expected.serialize());
          return {
            loginResponse: bytesToB64(init.ke2.serialize()),
            attemptId: crypto.randomUUID(),
          };
        },
      },
      finishLogin: {
        mutate: async ({ finishLoginRequest }: { finishLoginRequest: string }) => {
          const ke3 = KE3.deserialize(cfg, b64ToBytes(finishLoginRequest));
          const result = ExpectedAuthResult.deserialize(cfg, b64ToBytes(expected));
          if (server.authFinish(ke3, result) instanceof Error) throw new Error("UNAUTHORIZED");
          if (twoFactor) return { secondFactorRequired: true, challengeId: crypto.randomUUID() };
          const { recoveryVerifier: _, encryptedAccountKey, ...keys } = account!.userKeys;
          const { accountKeyEncryptionNonce, ...recoveryKeys } = keys;
          return {
            ...SUCCESS,
            serverKeyWrap: { encryptedAccountKey, accountKeyEncryptionNonce },
            recoveryKeys,
          };
        },
      },
      logout: { mutate: logout },
    },
  } as unknown as RegistrationTRPCClient & LoginTRPCClient;

  return { trpc, state, logout };
}

describe("checkRegistration (the server answers a taken email like a new one)", () => {
  it("confirms the keys of the registration that made the account, and ends its session", async () => {
    const { trpc, logout } = await fakeServer();
    const recoveryKey = genKey();
    const secretKey = generateSecretKey();
    await registerNewUser(trpc, EMAIL, PASSWORD, recoveryKey, undefined, secretKey);

    await expect(checkRegistration(trpc, EMAIL, PASSWORD, recoveryKey, secretKey)).resolves.toBe(
      "confirmed",
    );
    expect(logout).toHaveBeenCalledOnce();
    expect(secretsStore.hasServerSession).toBe(false);
  });

  it("finds a repeated sign-up's recovery key in no account, though the password signs in", async () => {
    const { trpc, logout } = await fakeServer();
    await registerNewUser(trpc, EMAIL, PASSWORD, genKey());
    const second = genKey();
    await registerNewUser(trpc, EMAIL, PASSWORD, second);

    await expect(checkRegistration(trpc, EMAIL, PASSWORD, second)).resolves.toBe("other_key");
    expect(logout).toHaveBeenCalledOnce();
  });

  it("is refused when the repeated sign-up made a new secret key", async () => {
    const { trpc, logout } = await fakeServer();
    await registerNewUser(trpc, EMAIL, PASSWORD, genKey(), undefined, generateSecretKey());
    const second = genKey();
    const secretKey = generateSecretKey();
    await registerNewUser(trpc, EMAIL, PASSWORD, second, undefined, secretKey);

    await expect(checkRegistration(trpc, EMAIL, PASSWORD, second, secretKey)).resolves.toBe(
      "refused",
    );
    expect(logout).not.toHaveBeenCalled();
  });

  it("is refused when the account asks for a second factor, which a new one never does", async () => {
    const { trpc } = await fakeServer({ twoFactor: true });
    const recoveryKey = genKey();
    await registerNewUser(trpc, EMAIL, PASSWORD, recoveryKey);

    await expect(checkRegistration(trpc, EMAIL, PASSWORD, recoveryKey)).resolves.toBe("refused");
  });

  it("claims nothing when the sign-in gets no answer", async () => {
    const { trpc, state } = await fakeServer();
    const recoveryKey = genKey();
    await registerNewUser(trpc, EMAIL, PASSWORD, recoveryKey);
    state.startError = new TRPCClientError("Failed to fetch");

    await expect(checkRegistration(trpc, EMAIL, PASSWORD, recoveryKey)).resolves.toBe("unchecked");
  });
});
