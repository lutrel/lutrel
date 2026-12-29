import {
  type AKEExportKeyPair,
  ExpectedAuthResult,
  KE1,
  KE3,
  OpaqueClient,
  OpaqueServer,
  RegistrationRecord,
  RegistrationResponse,
} from "@cloudflare/opaque-ts";
import {
  genKey,
  OPAQUE_SERVER_IDENTITY,
  opaqueConfig,
  wrapAccountKeyForServer,
} from "@repo/crypto";
import { opaqueKsf } from "@repo/crypto/services/opaque-ksf";
import { SECOND_FACTOR_EXPIRED, SECOND_FACTOR_INVALID } from "@repo/schema";
import { secretsStore } from "@repo/store";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { freshLogin, WrongPasswordError } from "../src/account/change-password";
import {
  LoginFinishFailedError,
  LoginStartFailedError,
  LoginThrottledError,
  type LoginTRPCClient,
  LoginUnreachableError,
  loginUser,
  OpaqueLoginFailedError,
  SecondFactorCancelledError,
  SecondFactorExpiredError,
  type SecondFactorPrompt,
} from "../src/login";
import { b64ToBytes, bytesToB64, opaqueInputFor, takeBytes } from "../src/opaque";
import { SUCCESS, trpcError } from "./fixtures/login-answers";

// Real, but with the key buffers a login takes from opaque-ts in reach of the tests.
vi.mock("../src/opaque", async (importActual) => {
  const actual = await importActual<typeof import("../src/opaque")>();
  return { ...actual, takeBytes: vi.fn(actual.takeBytes) };
});
beforeEach(() => void vi.mocked(takeBytes).mockClear());

/** The export key of the one login since the test started, and opaque-ts' own copy. */
function exportKeyBuffers() {
  const { calls, results } = vi.mocked(takeBytes).mock;
  expect(calls).toHaveLength(2);
  return { library: calls[1]![0], held: results[1]!.value as Uint8Array };
}

const PASSWORD = "correct horse battery staple";
const EMAIL = "alice@example.com";
const CODE = "123456";
const USER_ID = "user-1";

/**
 * A `login` router backed by a real in-process OPAQUE server, with one account.
 * `twoFactor`: finishLogin answers with a challenge, and `verifySecondFactor`
 * takes `CODE` (or answers with `verifyError`).
 */
async function fakeServer({ twoFactor = false, password = PASSWORD } = {}) {
  const cfg = opaqueConfig;
  const ake = await cfg.ake.generateAuthKeyPair();
  const keypair: AKEExportKeyPair = { private_key: ake.private_key, public_key: ake.public_key };
  const oprfSeed = Array.from(crypto.getRandomValues(new Uint8Array(cfg.hash.Nh)));
  const server = new OpaqueServer(cfg, oprfSeed, keypair, OPAQUE_SERVER_IDENTITY);

  const client = new OpaqueClient(cfg, opaqueKsf);
  const req = await client.registerInit(await opaqueInputFor(password, EMAIL));
  if (req instanceof Error) throw req;
  const resp = await server.registerInit(req, EMAIL);
  if (resp instanceof Error) throw resp;
  const fin = await client.registerFinish(
    RegistrationResponse.deserialize(cfg, resp.serialize()),
    OPAQUE_SERVER_IDENTITY,
    EMAIL,
  );
  if (fin instanceof Error) throw fin;
  const record = fin.record.serialize();
  const accountKey = genKey();
  const serverKeyWrap = await wrapAccountKeyForServer(Uint8Array.from(fin.export_key), accountKey);
  const success = { ...SUCCESS, serverKeyWrap };

  const attempts = new Map<string, string>();
  let starts = 0;
  const state: {
    startAnswer?: unknown;
    startError?: Error;
    finishError?: Error;
    verifyError?: Error;
    finishAnswer?: unknown;
  } = {};
  const verified: string[] = [];

  const trpc = {
    login: {
      startLogin: {
        mutate: async ({ startLoginRequest }: { startLoginRequest: string }) => {
          starts++;
          if (state.startError) throw state.startError;
          if (state.startAnswer) return state.startAnswer;
          const ke1 = KE1.deserialize(cfg, b64ToBytes(startLoginRequest));
          const init = await server.authInit(
            ke1,
            RegistrationRecord.deserialize(cfg, record),
            EMAIL,
            EMAIL,
          );
          if (init instanceof Error) throw init;
          const attemptId = crypto.randomUUID();
          attempts.set(attemptId, bytesToB64(init.expected.serialize()));
          return { loginResponse: bytesToB64(init.ke2.serialize()), attemptId };
        },
      },
      finishLogin: {
        mutate: async ({ attemptId, finishLoginRequest }: Record<string, string>) => {
          if (state.finishError) throw state.finishError;
          const ke3 = KE3.deserialize(cfg, b64ToBytes(finishLoginRequest!));
          const expected = ExpectedAuthResult.deserialize(
            cfg,
            b64ToBytes(attempts.get(attemptId!)!),
          );
          if (server.authFinish(ke3, expected) instanceof Error) throw new Error("UNAUTHORIZED");
          if (twoFactor) return { secondFactorRequired: true, challengeId: crypto.randomUUID() };
          return state.finishAnswer ?? success;
        },
      },
      verifySecondFactor: {
        mutate: async ({ code }: { challengeId: string; code: string }) => {
          verified.push(code);
          if (state.verifyError) throw state.verifyError;
          if (code !== CODE) throw trpcError("UNAUTHORIZED", 401, SECOND_FACTOR_INVALID);
          return success;
        },
      },
    },
  } as unknown as LoginTRPCClient;

  return { trpc, state, verified, accountKey, starts: () => starts };
}

/** A prompt answering with `codes` in turn (null: cancel). */
function promptWith(...codes: (string | null)[]) {
  return vi.fn<SecondFactorPrompt>(async () => codes.shift() ?? null);
}

describe("loginUser — NFKC", () => {
  // "é" as "e" + combining accent.
  const DECOMPOSED = "caf\u{65}\u{301}";

  it("logs in a registration typed the other way, in one attempt", async () => {
    const { trpc, starts } = await fakeServer({ password: "caf\u{e9}" });
    const info = await loginUser(
      trpc,
      vi.fn(async () => {}),
      EMAIL,
      DECOMPOSED,
    );
    expect(info.userId).toBe(USER_ID);
    expect(starts()).toBe(1);
  });

  it("tries a wrong ASCII password once", async () => {
    const { trpc, starts } = await fakeServer();
    await expect(
      loginUser(
        trpc,
        vi.fn(async () => {}),
        EMAIL,
        "wrong",
      ),
    ).rejects.toThrow();
    expect(starts()).toBe(1);
  });
});

describe("loginUser — second factor", () => {
  it("without two-factor never prompts", async () => {
    const { trpc, verified } = await fakeServer();
    const prompt = promptWith(CODE);
    const session = vi.fn(async () => {});

    const info = await loginUser(trpc, session, EMAIL, PASSWORD, prompt);

    expect(info.userId).toBe(USER_ID);
    expect(prompt).not.toHaveBeenCalled();
    expect(verified).toEqual([]);
    expect(session).toHaveBeenCalledOnce();
  });

  it("asks for a code and finishes with it", async () => {
    const { trpc, verified } = await fakeServer({ twoFactor: true });
    const prompt = promptWith(CODE);
    const session = vi.fn(async () => {});

    const info = await loginUser(trpc, session, EMAIL, PASSWORD, prompt);

    expect(info.userId).toBe(USER_ID);
    expect(prompt).toHaveBeenCalledExactlyOnceWith({ invalid: false });
    expect(verified).toEqual([CODE]);
    expect(session).toHaveBeenCalledWith("s-1", expect.any(Uint8Array), expect.any(Uint8Array));
  });

  it("tells the prompt of a lock since the login started, not of one before", async () => {
    const { trpc } = await fakeServer({ twoFactor: true });
    const prompt = promptWith(CODE, null);
    secretsStore.lockVault();
    await loginUser(trpc, async () => {}, EMAIL, PASSWORD, prompt);

    const login = loginUser(trpc, async () => {}, EMAIL, PASSWORD, prompt);
    secretsStore.lockVault();

    await expect(login).rejects.toBeInstanceOf(SecondFactorCancelledError);
    expect(prompt.mock.calls).toEqual([[{ invalid: false }], [{ invalid: false, locked: true }]]);
  });

  it("leaves a cancelled prompt alone: it may be a newer login's by then", async () => {
    const { trpc } = await fakeServer({ twoFactor: true });
    const prompt = Object.assign(promptWith(null), { done: vi.fn() });

    await expect(loginUser(trpc, async () => {}, EMAIL, PASSWORD, prompt)).rejects.toThrow();

    expect(prompt.done).not.toHaveBeenCalled();
  });

  it("asks again after a wrong code, telling the prompt it was wrong", async () => {
    const { trpc, verified } = await fakeServer({ twoFactor: true });
    const prompt = promptWith("000000", "111111", CODE);

    await loginUser(trpc, async () => {}, EMAIL, PASSWORD, prompt);

    expect(prompt.mock.calls.map(([state]) => state)).toEqual([
      { invalid: false },
      { invalid: true },
      { invalid: true },
    ]);
    expect(verified).toEqual(["000000", "111111", CODE]);
  });

  it("tells the prompt when the login is past the code step", async () => {
    const { trpc, state } = await fakeServer({ twoFactor: true });
    const passed = Object.assign(promptWith(CODE), { done: vi.fn() });
    await loginUser(trpc, async () => {}, EMAIL, PASSWORD, passed);
    expect(passed.done).toHaveBeenCalledOnce();

    state.verifyError = trpcError("UNAUTHORIZED", 401, SECOND_FACTOR_EXPIRED);
    const expired = Object.assign(promptWith(CODE), { done: vi.fn() });
    await expect(loginUser(trpc, async () => {}, EMAIL, PASSWORD, expired)).rejects.toThrow();
    expect(expired.done).toHaveBeenCalledOnce();
  });

  it("a closed prompt cancels the login without a session", async () => {
    const { trpc } = await fakeServer({ twoFactor: true });
    const session = vi.fn(async () => {});

    await expect(
      loginUser(trpc, session, EMAIL, PASSWORD, promptWith("000000", null)),
    ).rejects.toBeInstanceOf(SecondFactorCancelledError);
    expect(session).not.toHaveBeenCalled();
  });

  it("a cancel while the code is verified ends the login without a session", async () => {
    const { trpc } = await fakeServer({ twoFactor: true });
    const session = vi.fn(async () => {});
    const prompt = Object.assign(promptWith(CODE), { cancelled: () => true });

    await expect(loginUser(trpc, session, EMAIL, PASSWORD, prompt)).rejects.toBeInstanceOf(
      SecondFactorCancelledError,
    );
    expect(session).not.toHaveBeenCalled();
  });

  it("a cancel while a wrong code is verified does not ask again", async () => {
    const { trpc } = await fakeServer({ twoFactor: true });
    const prompt = Object.assign(promptWith("000000", CODE), { cancelled: () => true });

    await expect(loginUser(trpc, async () => {}, EMAIL, PASSWORD, prompt)).rejects.toBeInstanceOf(
      SecondFactorCancelledError,
    );
    expect(prompt).toHaveBeenCalledOnce();
  });

  it("a cancel while the code is verified wins over a failed request", async () => {
    const { trpc, state } = await fakeServer({ twoFactor: true });
    state.verifyError = new TRPCClientError("Failed to fetch");
    const prompt = Object.assign(promptWith(CODE), { cancelled: () => true });

    await expect(loginUser(trpc, async () => {}, EMAIL, PASSWORD, prompt)).rejects.toBeInstanceOf(
      SecondFactorCancelledError,
    );
  });

  it("without a prompt, a challenged login is cancelled", async () => {
    const { trpc } = await fakeServer({ twoFactor: true });
    await expect(loginUser(trpc, async () => {}, EMAIL, PASSWORD)).rejects.toBeInstanceOf(
      SecondFactorCancelledError,
    );
  });

  it("an expired challenge ends the login", async () => {
    const { trpc, state } = await fakeServer({ twoFactor: true });
    state.verifyError = trpcError("UNAUTHORIZED", 401, SECOND_FACTOR_EXPIRED);
    const prompt = promptWith(CODE, CODE);

    await expect(loginUser(trpc, async () => {}, EMAIL, PASSWORD, prompt)).rejects.toBeInstanceOf(
      SecondFactorExpiredError,
    );
    expect(prompt).toHaveBeenCalledOnce();
  });

  it("a throttled code ends the login as throttled", async () => {
    const { trpc, state } = await fakeServer({ twoFactor: true });
    state.verifyError = trpcError("TOO_MANY_REQUESTS", 429, "too many");
    await expect(
      loginUser(trpc, async () => {}, EMAIL, PASSWORD, promptWith(CODE)),
    ).rejects.toBeInstanceOf(LoginThrottledError);
  });
});

describe("loginUser — export key (ADR 0007)", () => {
  it("is held through the code prompt, opens the account key, and is wiped", async () => {
    const { trpc, accountKey } = await fakeServer({ twoFactor: true });
    const prompt = vi.fn<SecondFactorPrompt>(async () => {
      expect(exportKeyBuffers().held.some((b) => b !== 0)).toBe(true);
      return CODE;
    });

    const info = await loginUser(trpc, async () => {}, EMAIL, PASSWORD, prompt);

    expect(prompt).toHaveBeenCalledOnce();
    expect(info.accountKey).toEqual(accountKey);
    const { library, held } = exportKeyBuffers();
    expect([...library, ...held].every((b) => b === 0)).toBe(true);
    expect(JSON.stringify(info)).not.toContain("export");
  });

  const failing = async () => {
    throw new Error("not attached");
  };
  it.each<[string, (string | null)[], Error | undefined, (() => Promise<void>)?]>([
    ["the code prompt is closed", [null], undefined],
    ["the prompt is closed after a wrong code", ["000000", null], undefined],
    ["the challenge ran out", [CODE], trpcError("UNAUTHORIZED", 401, SECOND_FACTOR_EXPIRED)],
    ["the codes are throttled", [CODE], trpcError("TOO_MANY_REQUESTS", 429, "too many")],
    ["the connection drops", [CODE], new TRPCClientError("Failed to fetch")],
    ["the session can't be taken over", [CODE], undefined, failing],
  ])("is wiped when %s", async (_, codes, verifyError, session = async () => {}) => {
    const { trpc, state } = await fakeServer({ twoFactor: true });
    state.verifyError = verifyError;

    await expect(loginUser(trpc, session, EMAIL, PASSWORD, promptWith(...codes))).rejects.toThrow();

    const { library, held } = exportKeyBuffers();
    expect([...library, ...held].every((b) => b === 0)).toBe(true);
  });

  it("is wiped when the server refuses the finish", async () => {
    const { trpc, state } = await fakeServer();
    state.finishError = trpcError("UNAUTHORIZED", 401, "no");
    await expect(loginUser(trpc, async () => {}, EMAIL, PASSWORD)).rejects.toThrow();
    expect(exportKeyBuffers().held.every((b) => b === 0)).toBe(true);
  });

  it.each([
    ["is missing", undefined],
    [
      "was made with another export key",
      {
        encryptedAccountKey: btoa("\0".repeat(48)),
        accountKeyEncryptionNonce: btoa("\0".repeat(24)),
      },
    ],
  ])("gives no account key when the server's wrap %s", async (_, serverKeyWrap) => {
    const { trpc, state } = await fakeServer();
    state.finishAnswer = { ...SUCCESS, serverKeyWrap };
    const info = await loginUser(trpc, async () => {}, EMAIL, PASSWORD);
    expect(info.accountKey).toBeNull();
  });
});

describe("loginUser — request failures", () => {
  const networkError = () => new TRPCClientError("Failed to fetch");

  it.each([
    ["a network failure", networkError()],
    ["a server error", trpcError("INTERNAL_SERVER_ERROR", 500, "boom")],
    ["an unavailable server", trpcError("SERVICE_UNAVAILABLE", 503, "busy")],
  ])("%s at the start is unreachable, not a credentials error", async (_, err) => {
    const { trpc, state } = await fakeServer();
    state.startError = err;
    await expect(loginUser(trpc, async () => {}, EMAIL, PASSWORD)).rejects.toBeInstanceOf(
      LoginUnreachableError,
    );
  });

  it("the per-IP rate limit (no tRPC error body) is throttled, not unreachable", async () => {
    const { trpc, state } = await fakeServer();
    state.startError = new TRPCClientError("Too Many Requests", {
      meta: { response: new Response(null, { status: 429 }) },
    });
    await expect(loginUser(trpc, async () => {}, EMAIL, PASSWORD)).rejects.toBeInstanceOf(
      LoginThrottledError,
    );
  });

  it("a network failure at the finish is unreachable", async () => {
    const { trpc, state } = await fakeServer();
    state.finishError = networkError();
    await expect(loginUser(trpc, async () => {}, EMAIL, PASSWORD)).rejects.toBeInstanceOf(
      LoginUnreachableError,
    );
  });

  it("a refused finish is a credentials error", async () => {
    const { trpc, state } = await fakeServer();
    state.finishError = trpcError("UNAUTHORIZED", 401, "invalid user credentials");
    await expect(loginUser(trpc, async () => {}, EMAIL, PASSWORD)).rejects.toBeInstanceOf(
      LoginFinishFailedError,
    );
  });

  it("refuses a login answer with a device's password wrap, before any session", async () => {
    const { trpc, state } = await fakeServer();
    state.finishAnswer = {
      ...SUCCESS,
      serverKeyWrap: {
        encryptedAccountKey: btoa("\0".repeat(48)),
        accountKeyEncryptionNonce: btoa("\0".repeat(24)),
        passwordKekParams: { t: 3, m: 65536, p: 1 },
      },
    };
    const session = vi.fn(async () => {});

    await expect(loginUser(trpc, session, EMAIL, PASSWORD)).rejects.toBeInstanceOf(
      LoginUnreachableError,
    );
    expect(session).not.toHaveBeenCalled();
  });

  it("a refused start is a start failure", async () => {
    const { trpc, state } = await fakeServer();
    state.startError = trpcError("BAD_REQUEST", 400, "refused");
    await expect(loginUser(trpc, async () => {}, EMAIL, PASSWORD)).rejects.toBeInstanceOf(
      LoginStartFailedError,
    );
  });

  it("a login response that is no KE2 is a failed login", async () => {
    const { trpc, state } = await fakeServer();
    state.startAnswer = { loginResponse: btoa("nonsense"), attemptId: crypto.randomUUID() };
    await expect(loginUser(trpc, async () => {}, EMAIL, PASSWORD)).rejects.toBeInstanceOf(
      OpaqueLoginFailedError,
    );
  });

  it("any other refusal of a code fails the login", async () => {
    const { trpc, state } = await fakeServer({ twoFactor: true });
    state.verifyError = trpcError("UNAUTHORIZED", 401, "something else");
    await expect(
      loginUser(trpc, async () => {}, EMAIL, PASSWORD, promptWith(CODE)),
    ).rejects.toBeInstanceOf(LoginFinishFailedError);
  });

  it("reads the second-factor messages only from a 401", async () => {
    const { trpc, state } = await fakeServer({ twoFactor: true });
    state.verifyError = trpcError("INTERNAL_SERVER_ERROR", 500, SECOND_FACTOR_INVALID);
    const prompt = promptWith(CODE);
    await expect(loginUser(trpc, async () => {}, EMAIL, PASSWORD, prompt)).rejects.toBeInstanceOf(
      LoginUnreachableError,
    );
    expect(prompt).toHaveBeenCalledOnce();
  });

  it("a network failure while verifying the code is unreachable", async () => {
    const { trpc, state } = await fakeServer({ twoFactor: true });
    state.verifyError = networkError();
    await expect(
      loginUser(trpc, async () => {}, EMAIL, PASSWORD, promptWith(CODE)),
    ).rejects.toBeInstanceOf(LoginUnreachableError);
  });
});

describe("freshLogin — second factor", () => {
  class Failed extends Error {}
  const account = { email: EMAIL, userId: USER_ID };

  it("passes the prompt on and attaches the session", async () => {
    const { trpc } = await fakeServer({ twoFactor: true });
    const attach = vi.fn(async () => {});
    const prompt = promptWith(CODE);

    await freshLogin(trpc, attach, account, PASSWORD, Failed, prompt);

    expect(prompt).toHaveBeenCalledOnce();
    expect(attach).toHaveBeenCalledOnce();
  });

  it("lets a cancel through as itself, not as the caller's failure", async () => {
    const { trpc } = await fakeServer({ twoFactor: true });
    await expect(
      freshLogin(trpc, async () => {}, account, PASSWORD, Failed, promptWith(null)),
    ).rejects.toBeInstanceOf(SecondFactorCancelledError);
  });

  it("a wrong password still fails before any prompt", async () => {
    const { trpc } = await fakeServer({ twoFactor: true });
    const prompt = promptWith(CODE);
    await expect(
      freshLogin(trpc, async () => {}, account, "wrong", Failed, prompt),
    ).rejects.toBeInstanceOf(WrongPasswordError);
    expect(prompt).not.toHaveBeenCalled();
  });

  it("wipes the session key when attaching it fails", async () => {
    const { trpc } = await fakeServer();
    let sessionKey: Uint8Array | undefined;
    const attach = vi.fn(async (_id: string, key: Uint8Array) => {
      sessionKey = key;
      throw new Error("not attached");
    });

    await expect(freshLogin(trpc, attach, account, PASSWORD, Failed)).rejects.toThrow();

    expect(sessionKey?.every((b) => b === 0)).toBe(true);
  });
});
