import {
  decapsulateDeviceLogin,
  deviceLoginChallenge,
  deviceSessionKeyBytes,
  generateDeviceLoginKeyPair,
} from "@repo/crypto";
import { fromBase64, toBase64 } from "@repo/util";
import { TRPCClientError } from "@trpc/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectResult, ServerLogin } from "../src/hooks/use-connect-server";
import { reconnectWithDevice } from "../src/hooks/use-device-login";
import {
  DeviceLoginRejectedError,
  type LoginTRPCClient,
  LoginUnreachableError,
  noSecondFactor,
  type PendingDeviceLogin,
  SecondFactorCancelledError,
  startDeviceLogin,
} from "../src/login";
import {
  type BiometricAuthenticator,
  setBiometricAuthenticator,
} from "../src/util/biometric-authenticator";
import { SUCCESS, trpcError } from "./fixtures/login-answers";

const ASSERTION = { authenticatorData: "YQ==", clientDataJSON: "Yg==", signature: "Yw==" };
const NONCE = new Uint8Array(32).fill(7);

type FinishInput = Parameters<LoginTRPCClient["login"]["finishDeviceLogin"]["mutate"]>[0];

function fakeServer({ twoFactor = false } = {}) {
  const keys = generateDeviceLoginKeyPair();
  const state: { startError?: Error; finishError?: Error; serverPublicKey?: Uint8Array } = {};
  const started: unknown[] = [];
  const finished: FinishInput[] = [];
  const trpc = {
    login: {
      startDeviceLogin: {
        mutate: async (input: unknown) => {
          started.push(input);
          if (state.startError) throw state.startError;
          return {
            attemptId: "3f2b8c1e-9d4a-4f6b-8a2c-1e5d7b9f0a3c",
            nonce: toBase64(NONCE),
            serverPublicKey: toBase64(state.serverPublicKey ?? keys.publicKey),
          };
        },
      },
      finishDeviceLogin: {
        mutate: async (input: FinishInput) => {
          finished.push(input);
          if (state.finishError) throw state.finishError;
          if (twoFactor) return { secondFactorRequired: true, challengeId: crypto.randomUUID() };
          return SUCCESS;
        },
      },
      verifySecondFactor: { mutate: async () => SUCCESS },
    },
  } as unknown as LoginTRPCClient;

  return { trpc, keys, state, started, finished };
}

const noSession = async () => {};

describe("startDeviceLogin", () => {
  it("signs a challenge over the whole key exchange and ends up with the server's session key", async () => {
    const { trpc, keys, started, finished } = fakeServer();
    let session: { id: string; key: Uint8Array; salt: Uint8Array } | undefined;

    const pending = await startDeviceLogin(trpc, "credential-1");
    const login = await pending.finish(
      ASSERTION,
      async (id, key, salt) => {
        session = { id, key: Uint8Array.from(key), salt };
      },
      " Alice@Example.com ",
    );

    expect(started).toEqual([{ credentialId: "credential-1" }]);
    const [input] = finished;
    if (!input || !session) throw new Error("login not finished");
    const ciphertext = fromBase64(input.clientCiphertext);
    expect(pending.challenge).toEqual(deviceLoginChallenge(NONCE, keys.publicKey, ciphertext));
    expect(input).toMatchObject({
      attemptId: "3f2b8c1e-9d4a-4f6b-8a2c-1e5d7b9f0a3c",
      ...ASSERTION,
      authSalt: toBase64(session.salt),
    });
    expect(session.id).toBe(SUCCESS.sessionId);
    expect(session.key).toEqual(
      await deviceSessionKeyBytes(
        decapsulateDeviceLogin(keys.privateKey, ciphertext),
        pending.challenge,
      ),
    );
    const { sessionId: _, ...account } = SUCCESS;
    expect(login).toEqual({ ...account, email: "alice@example.com" });
    expect(pending.startedAt).toBeLessThanOrEqual(Date.now());
  });

  it("finishes only once", async () => {
    const { trpc, finished } = fakeServer();
    const pending = await startDeviceLogin(trpc, "credential-1");
    await pending.finish(ASSERTION, noSession, "alice@example.com");

    await expect(pending.finish(ASSERTION, noSession, "alice@example.com")).rejects.toBeInstanceOf(
      DeviceLoginRejectedError,
    );
    expect(finished).toHaveLength(1);
  });

  it("can't be finished after a discard", async () => {
    const { trpc, finished } = fakeServer();
    const pending = await startDeviceLogin(trpc, "credential-1");
    pending.discard();

    await expect(pending.finish(ASSERTION, noSession, "alice@example.com")).rejects.toBeInstanceOf(
      DeviceLoginRejectedError,
    );
    expect(finished).toEqual([]);
  });

  it.each([
    ["a refused", trpcError("UNAUTHORIZED", 401, "no"), DeviceLoginRejectedError],
    ["an unanswered", new TRPCClientError("Failed to fetch"), LoginUnreachableError],
  ])("reports %s start", async (_, err, expected) => {
    const { trpc, state } = fakeServer();
    state.startError = err;
    await expect(startDeviceLogin(trpc, "credential-1")).rejects.toBeInstanceOf(expected);
  });

  it("reports a server public key that can't be used as a server failure", async () => {
    const { trpc, state } = fakeServer();
    // The right length, but coefficients past ML-KEM's modulus.
    state.serverPublicKey = new Uint8Array(1216).fill(0xff);
    await expect(startDeviceLogin(trpc, "credential-1")).rejects.toBeInstanceOf(
      LoginUnreachableError,
    );
  });

  it.each([
    ["a refused", trpcError("UNAUTHORIZED", 401, "no"), DeviceLoginRejectedError],
    ["an unanswered", new TRPCClientError("Failed to fetch"), LoginUnreachableError],
  ])("reports %s finish without a session", async (_, err, expected) => {
    const { trpc, state } = fakeServer();
    state.finishError = err;
    const session = vi.fn(noSession);
    const pending = await startDeviceLogin(trpc, "credential-1");

    await expect(pending.finish(ASSERTION, session, "alice@example.com")).rejects.toBeInstanceOf(
      expected,
    );
    expect(session).not.toHaveBeenCalled();
  });

  it("wipes the session key when the session can't be taken over", async () => {
    const { trpc } = fakeServer();
    const pending = await startDeviceLogin(trpc, "credential-1");
    let sessionKey: Uint8Array | undefined;

    await expect(
      pending.finish(
        ASSERTION,
        async (_id, key) => {
          sessionKey = key;
          throw new Error("not attached");
        },
        "alice@example.com",
      ),
    ).rejects.toThrow("not attached");
    expect(sessionKey).toEqual(new Uint8Array(32));
  });

  it("asks for the second factor when the account has it on", async () => {
    const { trpc } = fakeServer({ twoFactor: true });
    const pending = await startDeviceLogin(trpc, "credential-1");

    const login = await pending.finish(
      ASSERTION,
      noSession,
      "alice@example.com",
      async () => "123456",
    );

    expect(login.userId).toBe(SUCCESS.userId);
  });

  it("sends the desktop device key's signature without a WebAuthn envelope", async () => {
    const { trpc, finished } = fakeServer();
    const pending = await startDeviceLogin(trpc, "credential-1");

    await pending.finish({ signature: "Yw==" }, noSession, "alice@example.com");

    const [input] = finished;
    expect(input?.signature).toBe("Yw==");
    expect(input).not.toHaveProperty("authenticatorData");
    expect(input).not.toHaveProperty("clientDataJSON");
  });

  it("without a prompt, a challenged login is cancelled", async () => {
    const { trpc } = fakeServer({ twoFactor: true });
    const pending = await startDeviceLogin(trpc, "credential-1");

    await expect(pending.finish(ASSERTION, noSession, "alice@example.com")).rejects.toBeInstanceOf(
      SecondFactorCancelledError,
    );
  });
});

describe("reconnectWithDevice", () => {
  afterEach(() => setBiometricAuthenticator(null));

  const MATERIAL = {
    biometricEncryptedAccountKey: "bak",
    biometricNonce: "bn",
    credentialId: "credential-1",
    prfSalt: "",
    biometricDeviceLogin: "1",
  };

  it("signs through the installed authenticator (the desktop app's Touch ID), for the profile", async () => {
    const accountKey = new Uint8Array(32).fill(1);
    const authenticate = vi.fn<BiometricAuthenticator["authenticate"]>(async () => ({
      accountKey,
      assertion: { signature: "Yw==" },
    }));
    setBiometricAuthenticator({ enroll: vi.fn(), authenticate, forget: vi.fn() });
    const challenge = new Uint8Array(32).fill(3);
    const { sessionId: _, ...account } = SUCCESS;
    const finish = vi.fn<PendingDeviceLogin["finish"]>(async () => ({
      ...account,
      email: "alice@example.com",
    }));
    const login: PendingDeviceLogin = {
      challenge,
      startedAt: Date.now(),
      finish,
      discard: vi.fn(),
    };
    const deviceLogin = {
      take: vi.fn(async () => login),
      prepare: vi.fn(),
      drop: vi.fn(),
      settle: vi.fn((_login: PendingDeviceLogin, result: ConnectResult) => result),
    };
    const connectWithDevice = vi.fn(async (run: ServerLogin) => {
      await run(noSession, "alice@example.com", noSecondFactor);
      return "online" as const;
    });

    const result = await reconnectWithDevice("profile-1", MATERIAL, deviceLogin, connectWithDevice);

    expect(result).toBe("online");
    expect(authenticate).toHaveBeenCalledWith(MATERIAL, { profileId: "profile-1", challenge });
    expect(finish.mock.calls[0]?.[0]).toEqual({ signature: "Yw==" });
    expect(accountKey).toEqual(new Uint8Array(32));
    expect(login.discard).toHaveBeenCalled();
  });
});
