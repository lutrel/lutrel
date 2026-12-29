import {
  type AKEExportKeyPair,
  ExpectedAuthResult,
  KE1,
  KE3,
  OpaqueServer,
  RegistrationRecord,
  RegistrationRequest,
} from "@cloudflare/opaque-ts";
import {
  createVault,
  generateSecretKey,
  genKey,
  getPasswordKekParams,
  OPAQUE_SERVER_IDENTITY,
  opaqueConfig,
  rotateVaultKey,
  setPasswordKekParams,
  unwrapAccountKeyWithRecoveryKey,
  unwrapVaultKey,
  wipe,
} from "@repo/crypto";
import { type MemberVault, SECOND_FACTOR_EXPIRED } from "@repo/schema";
import { secretsStore } from "@repo/store";
import { TRPCClientError } from "@trpc/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  PasswordChangeFailedError,
  PasswordChangeUnconfirmedError,
} from "../src/account/change-password";
import { generateLocalVault } from "../src/account/create-local-vault";
import {
  LinkAccountMismatchError,
  LinkLoginAgainError,
  LinkRejectedError,
  type LinkTRPCClient,
  LinkUnavailableError,
  LinkUnconfirmedError,
  type LocalVaultKeyring,
  localVaultKeyring,
  registerLocalVault,
} from "../src/account/link-local-vault";
import {
  loginUser,
  OpaqueLoginFailedError,
  SecondFactorCancelledError,
  SecondFactorExpiredError,
  type SecondFactorPrompt,
} from "../src/login";
import { b64ToBytes, bytesToB64 } from "../src/opaque";
import { wrapRecovery } from "../src/recover";
import { RegistrationFinishFailedError } from "../src/register";
import { trpcError } from "./fixtures/login-answers";

type FinishInput = Parameters<LinkTRPCClient["register"]["finishRegistration"]["mutate"]>[0];
type Change = Parameters<LinkTRPCClient["user"]["finishPasswordChange"]["mutate"]>[0];

const PASSWORD = "correct horse battery staple";
const EMAIL = "alice@example.com";
const CODE = "123456";

// `register` + `login` on a real in-process OPAQUE server; like the real one, a second
// registration of an email changes nothing.
async function fakeServer() {
  const cfg = opaqueConfig;
  const ake = await cfg.ake.generateAuthKeyPair();
  const keypair: AKEExportKeyPair = { private_key: ake.private_key, public_key: ake.public_key };
  const oprfSeed = Array.from(crypto.getRandomValues(new Uint8Array(cfg.hash.Nh)));
  const server = new OpaqueServer(cfg, oprfSeed, keypair, OPAQUE_SERVER_IDENTITY);
  const accounts = new Map<string, FinishInput & { userId: string }>();
  const attempts = new Map<string, { email: string; expected: string }>();
  const finished: FinishInput[] = [];
  const state = {
    refuseFinish: false,
    changeReply: "ok" as "ok" | "lost" | "not_taken",
    twoFactor: false,
    offline: undefined as "login" | "code" | undefined,
  };
  const challenges = new Map<string, unknown>();
  const changes = new Map<string, string>();
  const calls = { startLogin: 0, finishPasswordChange: 0, logout: 0 };

  const trpc = {
    user: {
      startPasswordChange: {
        mutate: async ({
          email,
          registrationRequest,
        }: {
          email: string;
          registrationRequest: string;
        }) => {
          // `freshAuthProcedure`: signed with the login's session.
          if (!secretsStore.hasServerSession) throw new Error("UNAUTHORIZED");
          const req = RegistrationRequest.deserialize(cfg, b64ToBytes(registrationRequest));
          const resp = await server.registerInit(req, email);
          if (resp instanceof Error) throw resp;
          const attemptId = crypto.randomUUID();
          changes.set(attemptId, email);
          return { attemptId, registrationResponse: bytesToB64(resp.serialize()) };
        },
      },
      finishPasswordChange: {
        mutate: async ({ attemptId, registrationRecord, serverKeyWrap, recoveryKeys }: Change) => {
          if (!secretsStore.hasServerSession) throw new Error("UNAUTHORIZED");
          calls.finishPasswordChange += 1;
          if (state.changeReply === "not_taken") throw new Error("network");
          const account = accounts.get(changes.get(attemptId)!)!;
          const {
            recoveryKekSalt,
            recoveryVerifier,
            encryptedAccountKeyRecovery,
            accountKeyEncryptionNonceRecovery,
          } = account.userKeys;
          account.registrationRecord = registrationRecord;
          account.userKeys = {
            ...(recoveryKeys ?? {
              recoveryKekSalt,
              recoveryVerifier,
              encryptedAccountKeyRecovery,
              accountKeyEncryptionNonceRecovery,
            }),
            ...serverKeyWrap,
          };
          if (state.changeReply === "lost") throw new Error("network");
          return { ok: true };
        },
      },
    },
    register: {
      startRegistration: {
        mutate: async ({
          email,
          registrationRequest,
        }: FinishInput & { registrationRequest: string }) => {
          const req = RegistrationRequest.deserialize(cfg, b64ToBytes(registrationRequest));
          const resp = await server.registerInit(req, email);
          if (resp instanceof Error) throw resp;
          return { registrationResponse: bytesToB64(resp.serialize()) };
        },
      },
      finishRegistration: {
        mutate: async (input: FinishInput) => {
          if (state.refuseFinish) throw trpcError("FORBIDDEN", 403, "FORBIDDEN");
          finished.push(input);
          if (!accounts.has(input.email))
            accounts.set(input.email, { ...input, userId: crypto.randomUUID() });
        },
      },
    },
    login: {
      logout: {
        mutate: async () => {
          calls.logout += 1;
        },
      },
      startLogin: {
        mutate: async ({
          email,
          startLoginRequest,
        }: {
          email: string;
          startLoginRequest: string;
        }) => {
          calls.startLogin += 1;
          if (state.offline === "login") throw new Error("network");
          const account = accounts.get(email);
          // The real server fakes a KE2, which the client refuses like a wrong password.
          if (!account) return { loginResponse: "AAAA", attemptId: crypto.randomUUID() };
          const ke1 = KE1.deserialize(cfg, b64ToBytes(startLoginRequest));
          const record = RegistrationRecord.deserialize(
            cfg,
            b64ToBytes(account.registrationRecord),
          );
          const init = await server.authInit(ke1, record, email, email);
          if (init instanceof Error) throw init;
          const attemptId = crypto.randomUUID();
          attempts.set(attemptId, { email, expected: bytesToB64(init.expected.serialize()) });
          return { loginResponse: bytesToB64(init.ke2.serialize()), attemptId };
        },
      },
      finishLogin: {
        mutate: async ({ attemptId, finishLoginRequest }: Record<string, string>) => {
          const attempt = attempts.get(attemptId!)!;
          const ke3 = KE3.deserialize(cfg, b64ToBytes(finishLoginRequest!));
          const expected = ExpectedAuthResult.deserialize(cfg, b64ToBytes(attempt.expected));
          if (server.authFinish(ke3, expected) instanceof Error) throw new Error("UNAUTHORIZED");
          const account = accounts.get(attempt.email)!;
          const { userKeys, personalVault, userKeyPair, vaults = [] } = account;
          const {
            recoveryKekSalt,
            recoveryVerifier: _v,
            encryptedAccountKeyRecovery,
            accountKeyEncryptionNonceRecovery,
            ...serverKeyWrap
          } = userKeys;
          const vaultKeys: MemberVault[] = [
            { ...personalVault, kind: "personal", role: "owner" },
            ...vaults.map((v) => ({ ...v, kind: "shared" as const, role: "owner" as const })),
          ];
          const success = {
            sessionId: "s-1",
            userId: account.userId,
            serverKeyWrap,
            recoveryKeys: {
              recoveryKekSalt,
              encryptedAccountKeyRecovery,
              accountKeyEncryptionNonceRecovery,
            },
            vaultKeys,
            userKeyPair,
          };
          if (!state.twoFactor) return success;
          const challengeId = crypto.randomUUID();
          challenges.set(challengeId, success);
          return { secondFactorRequired: true, challengeId };
        },
      },
      verifySecondFactor: {
        mutate: async ({ challengeId, code }: { challengeId: string; code: string }) => {
          if (state.offline === "code") throw new Error("network");
          if (code !== CODE) throw trpcError("UNAUTHORIZED", 401, SECOND_FACTOR_EXPIRED);
          return challenges.get(challengeId);
        },
      },
    },
  } as unknown as LinkTRPCClient;

  return { trpc, finished, accounts, state, calls };
}

async function localKeyring(
  password = PASSWORD,
): Promise<[keyring: LocalVaultKeyring, accountKey: Uint8Array]> {
  const local = await generateLocalVault(password);
  const work: MemberVault = {
    ...createVault(local.accountKey, { name: "Work" }),
    kind: "shared",
    role: "owner",
  };
  const keyring = localVaultKeyring(local.material, local.recovery, [...local.vaults, work]);
  wipe(local.recoveryKey);
  return [keyring, local.accountKey];
}

const previous = getPasswordKekParams();
beforeAll(() => setPasswordKekParams({ t: 1, m: 8, p: 1 }));
afterAll(() => setPasswordKekParams(previous));

describe("localVaultKeyring", () => {
  it("takes a rotated vault with its earlier keys as it is", async () => {
    const local = await generateLocalVault(PASSWORD);
    const vault = local.vaults[0]!;
    const { previousKey, ...next } = rotateVaultKey(
      local.accountKey,
      unwrapVaultKey(local.accountKey, vault),
      vault.vaultId,
      1,
      { name: "Personal" },
    );
    const rotated = [{ ...vault, ...next, previousKeys: [previousKey] }];

    const keyring = localVaultKeyring(local.material, local.recovery, rotated);

    expect(keyring.personalVault).toMatchObject({ keyVersion: 2, previousKeys: [previousKey] });
  });

  it("throws for a rotated vault missing an earlier key", async () => {
    const local = await generateLocalVault(PASSWORD);
    const rotated = local.vaults.map((v) => ({ ...v, keyVersion: 2 }));
    expect(() => localVaultKeyring(local.material, local.recovery, rotated)).toThrow(
      LinkUnavailableError,
    );
  });

  it("throws without a personal vault", async () => {
    const local = await generateLocalVault(PASSWORD);
    expect(() => localVaultKeyring(local.material, local.recovery, [])).toThrow(
      LinkUnavailableError,
    );
  });
});

describe("registerLocalVault", () => {
  it("registers the local keyring as it is and logs in to it, the session held back", async () => {
    const { trpc, finished } = await fakeServer();
    const [keyring, accountKey] = await localKeyring();

    const { info, session } = await registerLocalVault(trpc, EMAIL, PASSWORD, keyring, accountKey);

    // The recovery wrap, the verifier, the keypair and every vault go up unchanged; the server's
    // wrap is new, the device's password wrap stays here.
    expect(finished).toHaveLength(1);
    const { recovery, ...unchanged } = keyring;
    expect(finished[0]).toMatchObject({ email: EMAIL, ...unchanged, userKeys: recovery });
    expect(JSON.stringify(finished[0])).not.toContain("passwordKek");
    expect(accountKey.some((b) => b !== 0)).toBe(true);
    expect(info).not.toHaveProperty("accountKey");
    expect(finished[0]!.vaults).toHaveLength(1);
    expect(info.userKeyPair.publicKey).toBe(keyring.userKeyPair.publicKey);
    expect(info.vaultKeys.map((v) => v.vaultId)).toEqual([
      keyring.personalVault.vaultId,
      keyring.vaults![0]!.vaultId,
    ]);
    expect(session[0]).toBe("s-1");
  });

  it("finishes an interrupted link: the account exists, the invite is spent, the login decides", async () => {
    const { trpc, state } = await fakeServer();
    const [keyring, accountKey] = await localKeyring();
    await registerLocalVault(trpc, EMAIL, PASSWORD, keyring, accountKey, "invite");

    state.refuseFinish = true;
    const { info } = await registerLocalVault(trpc, EMAIL, PASSWORD, keyring, accountKey, "invite");

    expect(info.userKeyPair.publicKey).toBe(keyring.userKeyPair.publicKey);
  });

  it("refuses an email taken by another account with another password", async () => {
    const { trpc } = await fakeServer();
    const other = "someone else's password";
    await registerLocalVault(trpc, EMAIL, other, ...(await localKeyring(other)));

    await expect(
      registerLocalVault(trpc, EMAIL, PASSWORD, ...(await localKeyring())),
    ).rejects.toThrow(LinkRejectedError);
  });

  it("refuses an email taken by another account with the same password", async () => {
    const { trpc } = await fakeServer();
    await registerLocalVault(trpc, EMAIL, PASSWORD, ...(await localKeyring()));

    const mismatch = registerLocalVault(trpc, EMAIL, PASSWORD, ...(await localKeyring()));
    await expect(mismatch).rejects.toThrow(LinkAccountMismatchError);
    // Handed back to be ended, never attached.
    await expect(mismatch).rejects.toMatchObject({
      session: ["s-1", expect.any(Uint8Array), expect.anything()],
    });
  });

  it("refuses an account whose server wrap opens to another account key", async () => {
    const { trpc } = await fakeServer();
    const [keyring, accountKey] = await localKeyring();
    await registerLocalVault(trpc, EMAIL, PASSWORD, keyring, accountKey);

    const mismatch = registerLocalVault(trpc, EMAIL, PASSWORD, keyring, genKey());
    await expect(mismatch).rejects.toThrow(LinkAccountMismatchError);
  });

  it("reports the registration's failure when there is no account to log in to", async () => {
    const { trpc, state, accounts } = await fakeServer();
    state.refuseFinish = true;

    await expect(
      registerLocalVault(trpc, EMAIL, PASSWORD, ...(await localKeyring())),
    ).rejects.toThrow(RegistrationFinishFailedError);
    expect(accounts.size).toBe(0);
  });
});

// ADR 0008 D1: the fake server holds what a breach gives, the database and the OPRF seed.
describe("an account with a secret key", () => {
  const login = (trpc: LinkTRPCClient, password: string, secretKey?: Uint8Array) =>
    loginUser(trpc, async () => {}, EMAIL, password, undefined, secretKey);

  it("opens with the password and the key, never with the password alone", {
    timeout: 30_000,
  }, async () => {
    const { trpc } = await fakeServer();
    const [keyring, accountKey] = await localKeyring();
    const secretKey = generateSecretKey();
    const saved = secretKey.slice();

    const linking = registerLocalVault(
      trpc,
      EMAIL,
      PASSWORD,
      keyring,
      accountKey,
      undefined,
      secretKey,
    );
    // The caller's buffer may go before the link is done (an unmount).
    wipe(secretKey);
    await linking;

    await expect(login(trpc, PASSWORD)).rejects.toThrow(OpaqueLoginFailedError);
    await expect(login(trpc, PASSWORD, generateSecretKey())).rejects.toThrow(
      OpaqueLoginFailedError,
    );
    const opened = await login(trpc, PASSWORD, saved);
    expect(opened.accountKey).toEqual(accountKey);
  });

  it("links without a key as before: the password alone opens it", async () => {
    const { trpc } = await fakeServer();
    const [keyring, accountKey] = await localKeyring();
    await registerLocalVault(trpc, EMAIL, PASSWORD, keyring, accountKey);

    await expect(login(trpc, PASSWORD, generateSecretKey())).rejects.toThrow(
      OpaqueLoginFailedError,
    );
    expect((await login(trpc, PASSWORD)).accountKey).toEqual(accountKey);
  });
});
// PB-245: a keyless registration whose reply was lost, retried with a secret key (ADR 0008 D4).
describe("registerLocalVault over an account registered without the key", () => {
  const login = (trpc: LinkTRPCClient, secretKey?: Uint8Array) =>
    loginUser(trpc, async () => {}, EMAIL, PASSWORD, undefined, secretKey);

  /** The keyless account, and the retry's keys: a secret key and a new recovery wrap. */
  async function stuck() {
    const server = await fakeServer();
    const [keyring, accountKey] = await localKeyring();
    await registerLocalVault(server.trpc, EMAIL, PASSWORD, keyring, accountKey);
    const recovery = await wrapRecovery(accountKey, genKey());
    const secretKey = generateSecretKey();
    const link = () =>
      registerLocalVault(
        server.trpc,
        EMAIL,
        PASSWORD,
        { ...keyring, recovery },
        accountKey,
        "spent-invite",
        secretKey,
      );
    // The invite is spent by now.
    server.state.refuseFinish = true;
    server.calls.startLogin = 0;
    return { ...server, keyring, accountKey, recovery, secretKey, link };
  }

  it("turns the key and the saved kit's recovery wrap on, then logs in again", {
    timeout: 30_000,
  }, async () => {
    const { trpc, accounts, calls, recovery, secretKey, link } = await stuck();

    const { info, session, replacedRecovery, changedKeys } = await link();

    expect(replacedRecovery).toBe(true);
    expect(changedKeys).toBe(true);
    // Refused with the key, through without it, and again after the change ended that session.
    expect(calls.startLogin).toBe(3);
    expect(accounts.get(EMAIL)!.userKeys).toMatchObject(recovery);
    const { recoveryVerifier: _v, ...wrap } = recovery;
    expect(info.recoveryKeys).toEqual(wrap);
    expect(session[1].some((b) => b !== 0)).toBe(true);
    expect(secretsStore.hasServerSession).toBe(false);
    await expect(login(trpc)).rejects.toThrow(OpaqueLoginFailedError);
    await expect(login(trpc, secretKey)).resolves.toBeDefined();
  });

  it.each([
    ["lost", 1],
    ["not_taken", 2],
  ] as const)(
    "finishes on the next retry after a %s password change",
    {
      timeout: 30_000,
    },
    async (reply, sent) => {
      const { accounts, state, calls, recovery, link } = await stuck();
      state.changeReply = reply;

      await expect(link()).rejects.toThrow(PasswordChangeUnconfirmedError);
      expect(calls.logout).toBe(1);
      expect(secretsStore.hasServerSession).toBe(false);

      state.changeReply = "ok";
      await expect(link()).resolves.toBeDefined();
      expect(calls.finishPasswordChange).toBe(sent);
      expect(accounts.get(EMAIL)!.userKeys).toMatchObject(recovery);
    },
  );

  it("changes the keys when only the secret key has to be turned on", {
    timeout: 30_000,
  }, async () => {
    const { trpc, keyring, accountKey, secretKey } = await stuck();

    await expect(
      registerLocalVault(trpc, EMAIL, PASSWORD, keyring, accountKey, undefined, secretKey),
    ).resolves.toMatchObject({ replacedRecovery: false, changedKeys: true });
  });

  it("never changes an account holding another vault's keys", { timeout: 30_000 }, async () => {
    const { trpc, calls, accountKey, secretKey } = await stuck();
    const [other] = await localKeyring();

    await expect(
      registerLocalVault(trpc, EMAIL, PASSWORD, other, accountKey, undefined, secretKey),
    ).rejects.toThrow(LinkAccountMismatchError);
    expect(calls.finishPasswordChange).toBe(0);
  });

  it("stays rejected when the password opens it neither way", { timeout: 30_000 }, async () => {
    const { trpc, state, calls, keyring, accountKey, secretKey } = await stuck();
    state.refuseFinish = false;

    await expect(
      registerLocalVault(
        trpc,
        EMAIL,
        "another password",
        keyring,
        accountKey,
        undefined,
        secretKey,
      ),
    ).rejects.toThrow(LinkRejectedError);
    expect(calls.startLogin).toBe(2);
  });

  const attachOther = () =>
    secretsStore.unlockSession("other", new Uint8Array(32).fill(7), new Uint8Array(32));

  it("attaches nothing to a vault locked during the link, and still ends its login", {
    timeout: 30_000,
  }, async () => {
    const { trpc, calls, link } = await stuck();
    const finishLogin = trpc.login.finishLogin.mutate;
    vi.spyOn(trpc.login.finishLogin, "mutate").mockImplementation(async (...args) => {
      const reply = await finishLogin(...args);
      secretsStore.lock();
      return reply;
    });

    await expect(link()).rejects.toThrow(PasswordChangeFailedError);
    expect(calls.finishPasswordChange).toBe(0);
    expect(calls.logout).toBe(1);
    expect(secretsStore.hasServerSession).toBe(false);
  });

  it("leaves a session attached meanwhile alone", { timeout: 30_000 }, async () => {
    const { calls, link } = await stuck();
    await attachOther();

    await expect(link()).rejects.toThrow(PasswordChangeFailedError);
    expect(secretsStore.sessionId).toBe("other");
    expect(calls.finishPasswordChange).toBe(0);
    expect(calls.logout).toBe(0);
    secretsStore.lock();
  });

  it("detaches only its own session: a lock and another sign-in during the change", {
    timeout: 30_000,
  }, async () => {
    const { trpc, calls, link } = await stuck();
    vi.spyOn(trpc.user.startPasswordChange, "mutate").mockImplementation(async () => {
      secretsStore.lock();
      await attachOther();
      throw new Error("network");
    });

    await expect(link()).rejects.toThrow(PasswordChangeFailedError);
    expect(secretsStore.sessionId).toBe("other");
    expect(calls.logout).toBe(0);
    secretsStore.lock();
  });

  it.each([
    [
      new TRPCClientError("slow down", {
        result: { error: { data: { httpStatus: 429 } } },
      } as never),
    ],
    [new Error("network")],
  ])("tries without the key after a refusal only, not after %o", async (error) => {
    const { trpc, calls, link } = await stuck();
    const startLogin = vi.spyOn(trpc.login.startLogin, "mutate").mockRejectedValue(error);

    await expect(link()).rejects.toThrow();
    expect(startLogin).toHaveBeenCalledTimes(1);
    expect(calls.finishPasswordChange).toBe(0);
  });
});

// PB-248: a local recovery after a link that didn't finish gives the vault a new recovery wrap.
describe("registerLocalVault after a local recovery", () => {
  const login = (trpc: LinkTRPCClient, secretKey?: Uint8Array) =>
    loginUser(trpc, async () => {}, EMAIL, PASSWORD, undefined, secretKey);

  /** A link without a key whose reply was lost, then a local recovery that keeps the password. */
  async function recovered() {
    const server = await fakeServer();
    const [keyring, accountKey] = await localKeyring();
    vi.spyOn(server.trpc.login.startLogin, "mutate").mockRejectedValueOnce(new Error("network"));
    await expect(
      registerLocalVault(server.trpc, EMAIL, PASSWORD, keyring, accountKey),
    ).rejects.toThrow();
    expect(server.accounts.get(EMAIL)!.userKeys).toMatchObject(keyring.recovery);

    const recoveryKey = genKey();
    const recovery = await wrapRecovery(accountKey, recoveryKey);
    const link = () =>
      registerLocalVault(server.trpc, EMAIL, PASSWORD, { ...keyring, recovery }, accountKey);
    return { ...server, accountKey, recovery, recoveryKey, link };
  }

  it("puts the vault's recovery wrap on the account before resolving, for the profile too", {
    timeout: 30_000,
  }, async () => {
    const { trpc, accounts, calls, accountKey, recovery, recoveryKey, link } = await recovered();

    const { info, session, replacedRecovery } = await link();

    expect(replacedRecovery).toBe(true);
    const { userKeys } = accounts.get(EMAIL)!;
    expect(userKeys).toMatchObject(recovery);
    await expect(unwrapAccountKeyWithRecoveryKey(recoveryKey, userKeys)).resolves.toEqual(
      accountKey,
    );
    const { recoveryVerifier: _v, ...wrap } = recovery;
    expect(info.recoveryKeys).toEqual(wrap);
    expect(calls.finishPasswordChange).toBe(1);
    expect(session[1].some((b) => b !== 0)).toBe(true);
    expect(secretsStore.hasServerSession).toBe(false);
    await expect(login(trpc)).resolves.toBeDefined();
  });

  it("sends nothing when the account's wrap is the vault's", { timeout: 30_000 }, async () => {
    const { calls, link } = await recovered();
    await link();

    await expect(link()).resolves.toMatchObject({ replacedRecovery: false, changedKeys: false });

    expect(calls.finishPasswordChange).toBe(1);
  });

  it.each([
    ["lost", 1],
    ["not_taken", 2],
  ] as const)(
    "finishes on the next retry after a %s change of the wrap",
    { timeout: 30_000 },
    async (reply, sent) => {
      const { accounts, state, calls, recovery, link } = await recovered();
      state.changeReply = reply;

      await expect(link()).rejects.toThrow(PasswordChangeUnconfirmedError);
      expect(calls.logout).toBe(1);
      expect(secretsStore.hasServerSession).toBe(false);

      state.changeReply = "ok";
      await expect(link()).resolves.toBeDefined();
      expect(calls.finishPasswordChange).toBe(sent);
      expect(accounts.get(EMAIL)!.userKeys).toMatchObject(recovery);
    },
  );

  it("resolves nothing when the vault is locked during the change, and the retry finishes it", {
    timeout: 30_000,
  }, async () => {
    const { trpc, accounts, calls, recovery, link } = await recovered();
    const start = trpc.user.startPasswordChange.mutate;
    const spy = vi
      .spyOn(trpc.user.startPasswordChange, "mutate")
      .mockImplementation(async (...args) => {
        const reply = await start(...args);
        secretsStore.lock();
        return reply;
      });

    await expect(link()).rejects.toThrow();
    expect(accounts.get(EMAIL)!.userKeys).not.toMatchObject(recovery);
    expect(calls.logout).toBe(1);
    expect(secretsStore.hasServerSession).toBe(false);

    spy.mockRestore();
    await link();
    expect(accounts.get(EMAIL)!.userKeys).toMatchObject(recovery);
  });

  it("keeps the secret key the login used", { timeout: 30_000 }, async () => {
    const { trpc, accounts } = await fakeServer();
    const [keyring, accountKey] = await localKeyring();
    const secretKey = generateSecretKey();
    const link = (next: LocalVaultKeyring) =>
      registerLocalVault(trpc, EMAIL, PASSWORD, next, accountKey, undefined, secretKey);
    await link(keyring);
    const recovery = await wrapRecovery(accountKey, genKey());

    await link({ ...keyring, recovery });

    expect(accounts.get(EMAIL)!.userKeys).toMatchObject(recovery);
    await expect(login(trpc, secretKey)).resolves.toBeDefined();
    await expect(login(trpc)).rejects.toThrow(OpaqueLoginFailedError);
  });
});

// PB-253: the vault's account exists already and has two-factor on.
describe("registerLocalVault to an account with two-factor on", () => {
  /** The account was registered with a secret key or without; the retry's invite is spent. */
  async function twoFactorAccount({ registeredWithKey = true } = {}) {
    const server = await fakeServer();
    const [keyring, accountKey] = await localKeyring();
    const secretKey = generateSecretKey();
    const link = (key: Uint8Array | undefined, prompt?: SecondFactorPrompt) =>
      registerLocalVault(server.trpc, EMAIL, PASSWORD, keyring, accountKey, "invite", key, prompt);
    await link(registeredWithKey ? secretKey : undefined);
    Object.assign(server.state, { refuseFinish: true, twoFactor: true });
    server.calls.startLogin = 0;
    return { ...server, link: (prompt: SecondFactorPrompt) => link(secretKey, prompt) };
  }

  it("asks for the code and finishes", { timeout: 30_000 }, async () => {
    const { calls, link } = await twoFactorAccount();
    const prompt = vi.fn<SecondFactorPrompt>(async () => CODE);

    const { session, changedKeys } = await link(prompt);

    expect(prompt).toHaveBeenCalledExactlyOnceWith({ invalid: false });
    expect(session[0]).toBe("s-1");
    expect(changedKeys).toBe(false);
    expect(calls.startLogin).toBe(1);
  });

  it.each([
    ["closed", null, SecondFactorCancelledError],
    ["expired", "000000", SecondFactorExpiredError],
  ])(
    "a %s prompt wins over the refused registration, with no try without the key",
    { timeout: 30_000 },
    async (_how, code, error) => {
      const { calls, link } = await twoFactorAccount();

      await expect(link(async () => code)).rejects.toThrow(error);

      expect(calls.startLogin).toBe(1);
      expect(secretsStore.hasServerSession).toBe(false);
    },
  );

  it.each(["login", "code"] as const)(
    "can't tell whether the account exists when the %s check gets no answer",
    { timeout: 30_000 },
    async (offline) => {
      const { state, link } = await twoFactorAccount();
      state.offline = offline;

      await expect(link(async () => CODE)).rejects.toThrow(LinkUnconfirmedError);
    },
  );

  it("asks again for the login after turning the key on", { timeout: 30_000 }, async () => {
    const { calls, link } = await twoFactorAccount({ registeredWithKey: false });
    const prompt = vi.fn<SecondFactorPrompt>(async () => CODE);

    await expect(link(prompt)).resolves.toMatchObject({ changedKeys: true });

    expect(prompt.mock.calls).toEqual([[{ invalid: false }], [{ invalid: false, again: true }]]);
    expect(calls.startLogin).toBe(3);
    expect(calls.finishPasswordChange).toBe(1);
  });

  it("resolves nothing when the second prompt is closed, and linking again finishes it", {
    timeout: 30_000,
  }, async () => {
    const { calls, link } = await twoFactorAccount({ registeredWithKey: false });
    const prompt = vi.fn<SecondFactorPrompt>(async () => null).mockResolvedValueOnce(CODE);

    await expect(link(prompt)).rejects.toThrow(LinkLoginAgainError);
    expect(secretsStore.hasServerSession).toBe(false);

    await expect(link(async () => CODE)).resolves.toMatchObject({ changedKeys: false });
    expect(calls.finishPasswordChange).toBe(1);
  });

  it("ends the second login of a vault locked while its prompt is open", {
    timeout: 30_000,
  }, async () => {
    const { calls, link } = await twoFactorAccount({ registeredWithKey: false });
    const prompt = vi
      .fn<SecondFactorPrompt>(async () => {
        secretsStore.lock();
        return CODE;
      })
      .mockResolvedValueOnce(CODE);

    await expect(link(prompt)).rejects.toThrow(LinkLoginAgainError);

    expect(calls.logout).toBe(1);
    expect(secretsStore.hasServerSession).toBe(false);
  });

  it("tells the prompt of a lock before the login started", { timeout: 30_000 }, async () => {
    const { link } = await twoFactorAccount();
    const prompt = vi.fn<SecondFactorPrompt>(async () => null);

    const linking = link(prompt);
    secretsStore.lock();

    await expect(linking).rejects.toThrow(SecondFactorCancelledError);
    expect(prompt).toHaveBeenCalledExactlyOnceWith({ invalid: false, locked: true });
  });

  it("changes nothing when the vault is locked while the prompt is open", {
    timeout: 30_000,
  }, async () => {
    const { calls, link } = await twoFactorAccount({ registeredWithKey: false });

    const linking = link(async () => {
      secretsStore.lock();
      return CODE;
    });

    await expect(linking).rejects.toThrow(PasswordChangeFailedError);
    expect(calls.finishPasswordChange).toBe(0);
    expect(calls.logout).toBe(1);
    expect(secretsStore.hasServerSession).toBe(false);
  });
});
