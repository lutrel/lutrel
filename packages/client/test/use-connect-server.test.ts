// @vitest-environment jsdom
import {
  generateSecretKey,
  genKey,
  getPasswordKekParams,
  sealPendingRecovery,
  setPasswordKekParams,
} from "@repo/crypto";
import type { PendingRecovery } from "@repo/schema";
import { secretsStore } from "@repo/store";
import { fromString, toBase64 } from "@repo/util";
import { act, type ContextType, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateLocalVault, type NewLocalVault } from "../src/account/create-local-vault";
import { wrapGivenAccountKeyForPassword } from "../src/account/rekey-password-keys";
import { type ServerLogin, useConnectServer } from "../src/hooks/use-connect-server";
import {
  type AccountLogin,
  DeviceLoginRejectedError,
  type LoginSessionFn,
  LoginThrottledError,
  OpaqueLoginFailedError,
  SecondFactorCancelledError,
  SecondFactorExpiredError,
  type SecondFactorPrompt,
} from "../src/login";
import { SessionContext } from "../src/providers/SessionProvider";
import { unwrapAccountKeyWithPassword } from "../src/util/derive-password-kek";

// Real hook, HeldSession, key check and secretsStore; the store and the server are replaced.
const store = vi.hoisted(() => ({
  active: null as unknown,
  current: () => store.active,
  saveAccount: vi.fn(),
  forgetQuickUnlock: vi.fn(),
  loadSecretKey: vi.fn(async (): Promise<Uint8Array | null> => null),
  saveSecretKey: vi.fn(),
}));
vi.mock("../src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store,
  reloadVaultKeys: vi.fn(),
}));
vi.mock("../src/util/trpc", () => ({ useTRPC: () => ({}), useTRPCClient: () => ({}) }));
vi.mock("../src/util/persist-session", () => ({ persistSession: vi.fn(async () => {}) }));
const deriveOpaquePassword = vi.hoisted(() =>
  vi.fn<(password: string, email: string, secretKey?: Uint8Array) => Promise<Uint8Array>>(),
);
vi.mock("@repo/crypto", async (importActual) => ({
  ...(await importActual<object>()),
  deriveOpaquePassword,
}));
const loginWithOpaquePassword = vi.hoisted(() => vi.fn());
vi.mock("../src/login", async (importActual) => ({
  ...(await importActual<object>()),
  loginWithOpaquePassword,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PASSWORD = "hunter2hunter2";
const USER_ID = "u-alice";
const attachServer = vi.fn<LoginSessionFn>();
const getVaults = vi.fn();

const unmounts: (() => void)[] = [];
function renderConnect(prompt = vi.fn<SecondFactorPrompt>()) {
  const result = { current: undefined as unknown as ReturnType<typeof useConnectServer> };
  function Probe() {
    result.current = useConnectServer(prompt);
    return null;
  }
  const session = { attachServer } as unknown as ContextType<typeof SessionContext>;
  const root = createRoot(document.createElement("div"));
  act(() =>
    root.render(createElement(SessionContext.Provider, { value: session }, createElement(Probe))),
  );
  unmounts.push(() => root.unmount());
  return result.current;
}

const isZero = (bytes: Uint8Array) => bytes.every((b) => b === 0);

/** A reset made on this device, sealed under the vault's account key, choosing `secretKey`. */
function sealedReset(secretKey: Uint8Array | null) {
  const pending: PendingRecovery = {
    recoveryAuthKey: toBase64(new Uint8Array(32)),
    recoveryKeys: local.recovery,
    secretKey: secretKey && toBase64(secretKey),
  };
  return sealPendingRecovery(local.accountKey, fromString(JSON.stringify(pending)));
}
const salt = () => new Uint8Array<ArrayBuffer>(new ArrayBuffer(32));

let local: NewLocalVault;
let info: AccountLogin;
let sessionKey: Uint8Array;

/** A login that gets a session (its key `sessionKey`), then ends with `outcome`. */
function loginThen(outcome: () => AccountLogin | Promise<AccountLogin> = () => info): ServerLogin {
  return async (session) => {
    await session("s-1", sessionKey, salt());
    return await outcome();
  };
}

const previous = getPasswordKekParams();
beforeAll(async () => {
  setPasswordKekParams({ t: 1, m: 8, p: 1 });
  local = await generateLocalVault(PASSWORD);
});
afterAll(() => setPasswordKekParams(previous));

beforeEach(() => {
  vi.resetAllMocks();
  secretsStore.unlockWithAccountKey(local.accountKey.slice());
  secretsStore.loadVaultKeys(local.vaults);
  sessionKey = new Uint8Array(32).fill(5);
  info = {
    userId: USER_ID,
    accountKey: local.accountKey.slice(),
    recoveryKeys: local.recovery,
    vaultKeys: local.vaults,
    userKeyPair: local.material.userKeyPair,
  } as unknown as AccountLogin;
  store.active = {
    entry: { profileId: local.profile.profileId },
    profile: { ...local.profile, mode: "linked", email: "alice@example.com", userId: USER_ID },
    accountKeyMaterial: local.material,
    pendingRecovery: false,
    vault: { getVaults },
  };
  getVaults.mockResolvedValue(local.vaults);
  store.saveAccount.mockResolvedValue(undefined);
  attachServer.mockResolvedValue(undefined);
});

afterEach(() => {
  for (const unmount of unmounts.splice(0)) act(unmount);
  secretsStore.lock();
});

describe("useConnectServer", () => {
  it("attaches a checked session, handing its key over unwiped", async () => {
    const { connectWithDevice } = renderConnect();

    expect(await connectWithDevice(loginThen())).toBe("online");

    expect(attachServer).toHaveBeenCalledWith("s-1", sessionKey, expect.any(Uint8Array));
    expect(isZero(sessionKey)).toBe(false);
    expect(isZero(info.accountKey!)).toBe(true);
  });

  it("tells the code prompt of a lock since the connect started", async () => {
    const prompt = vi.fn<SecondFactorPrompt>(async () => null);
    const { connectWithDevice } = renderConnect(prompt);

    const result = await connectWithDevice(async (_session, _email, ask) => {
      secretsStore.lockVault();
      await ask({ invalid: false });
      throw new SecondFactorCancelledError();
    });

    expect(result).toBe("second_factor");
    expect(prompt).toHaveBeenCalledExactlyOnceWith({ invalid: false, locked: true });
  });

  it.each([
    ["rejected", new OpaqueLoginFailedError()],
    ["rejected", new DeviceLoginRejectedError()],
    ["second_factor", new SecondFactorCancelledError()],
    ["second_factor", new SecondFactorExpiredError()],
    ["throttled", new LoginThrottledError()],
    ["unreachable", new Error("network")],
  ])("reads a login that fails as %s, wiping a session it held (%o)", async (result, error) => {
    const { connectWithDevice } = renderConnect();

    expect(
      await connectWithDevice(
        loginThen(() => {
          throw error;
        }),
      ),
    ).toBe(result);

    expect(isZero(sessionKey)).toBe(true);
    expect(attachServer).not.toHaveBeenCalled();
  });

  it("reads a login that holds no session as unreachable", async () => {
    const { connectWithDevice } = renderConnect();

    expect(await connectWithDevice(async () => info)).toBe("unreachable");

    expect(attachServer).not.toHaveBeenCalled();
  });

  it("rejects another account behind the email and wipes its session key", async () => {
    const { connectWithDevice } = renderConnect();

    expect(await connectWithDevice(loginThen(() => ({ ...info, userId: "u-other" })))).toBe(
      "rejected",
    );

    expect(isZero(sessionKey)).toBe(true);
    expect(isZero(info.accountKey!)).toBe(true);
    expect(store.saveAccount).not.toHaveBeenCalled();
    expect(attachServer).not.toHaveBeenCalled();
  });

  it("cancels when the vault is locked during the login, and wipes the session key", async () => {
    const { connectWithDevice } = renderConnect();

    expect(
      await connectWithDevice(
        loginThen(() => {
          secretsStore.lock();
          return info;
        }),
      ),
    ).toBe("cancelled");

    expect(isZero(sessionKey)).toBe(true);
    expect(attachServer).not.toHaveBeenCalled();
  });

  it.each<[string, () => Partial<AccountLogin>]>([
    ["a server wrap that opens to another account key", () => ({ accountKey: genKey() })],
    ["a server wrap that doesn't open", () => ({ accountKey: null })],
    [
      "another keypair",
      () => ({ userKeyPair: { ...info.userKeyPair, encryptedPrivateKey: btoa("x".repeat(80)) } }),
    ],
  ])("rejects %s: nothing on the device is replaced", async (_, other) => {
    const { connectWithDevice } = renderConnect();
    info = { ...info, ...other() };

    expect(await connectWithDevice(loginThen())).toBe("rejected");

    expect(isZero(sessionKey)).toBe(true);
    if (info.accountKey) expect(isZero(info.accountKey)).toBe(true);
    expect(store.saveAccount).not.toHaveBeenCalled();
    expect(store.forgetQuickUnlock).not.toHaveBeenCalled();
    expect(attachServer).not.toHaveBeenCalled();
  });

  it("takes a device login without an account key, and keeps the device's wrap", async () => {
    const { connectWithDevice } = renderConnect();
    const { accountKey: _, ...deviceInfo } = info;

    expect(await connectWithDevice(loginThen(() => deviceInfo))).toBe("online");

    expect(store.saveAccount.mock.calls[0]?.[1]).toEqual(local.material);
    expect(store.forgetQuickUnlock).not.toHaveBeenCalled();
  });

  it("reads a failing key check as unreachable, and wipes the session key", async () => {
    getVaults.mockRejectedValueOnce(new Error("sqlite busy"));
    const { connectWithDevice } = renderConnect();

    expect(await connectWithDevice(loginThen())).toBe("unreachable");

    expect(isZero(sessionKey)).toBe(true);
    expect(attachServer).not.toHaveBeenCalled();
  });

  it("cancels a key check that failed because the vault was locked, and wipes the session key", async () => {
    getVaults.mockImplementationOnce(async () => {
      secretsStore.lock();
      throw new Error("closed");
    });
    const { connectWithDevice } = renderConnect();

    expect(await connectWithDevice(loginThen())).toBe("cancelled");

    expect(isZero(sessionKey)).toBe(true);
  });

  it("cancels when the vault is locked during the key check, and wipes the session key", async () => {
    getVaults.mockImplementationOnce(async () => {
      secretsStore.lock();
      return local.vaults;
    });
    const { connectWithDevice } = renderConnect();

    expect(await connectWithDevice(loginThen())).toBe("cancelled");

    expect(isZero(sessionKey)).toBe(true);
    expect(store.saveAccount).not.toHaveBeenCalled();
  });

  it("reads a failing save as unreachable, and wipes the session key", async () => {
    store.saveAccount.mockRejectedValueOnce(new Error("disk full"));
    const { connectWithDevice } = renderConnect();

    expect(await connectWithDevice(loginThen())).toBe("unreachable");

    expect(isZero(sessionKey)).toBe(true);
    expect(attachServer).not.toHaveBeenCalled();
  });

  it("cancels when the vault is locked during the save, and wipes the session key", async () => {
    store.saveAccount.mockImplementationOnce(async () => secretsStore.lock());
    const { connectWithDevice } = renderConnect();

    expect(await connectWithDevice(loginThen())).toBe("cancelled");

    expect(isZero(sessionKey)).toBe(true);
    expect(attachServer).not.toHaveBeenCalled();
  });

  it("reads a failing attach as unreachable, and wipes the session key", async () => {
    attachServer.mockRejectedValueOnce(new Error("hkdf failed"));
    const { connectWithDevice } = renderConnect();

    expect(await connectWithDevice(loginThen())).toBe("unreachable");

    expect(isZero(sessionKey)).toBe(true);
  });

  it("cancels before the login when the vault is locked or the profile isn't linked", async () => {
    const login = vi.fn(loginThen());
    const { connectWithDevice } = renderConnect();

    store.active = { ...(store.active as object), profile: local.profile };
    expect(await connectWithDevice(login)).toBe("cancelled");
    secretsStore.lock();
    expect(await connectWithDevice(login)).toBe("cancelled");

    expect(login).not.toHaveBeenCalled();
  });

  it("reads a profile without key material as unreachable, before the login", async () => {
    store.active = { ...(store.active as object), accountKeyMaterial: null };
    const login = vi.fn(loginThen());
    const { connectWithDevice } = renderConnect();

    expect(await connectWithDevice(login)).toBe("unreachable");

    expect(login).not.toHaveBeenCalled();
  });

  it("wipes the OPAQUE password and the session key when a password reconnect fails", async () => {
    const opaquePassword = new Uint8Array(32).fill(9);
    loginWithOpaquePassword.mockImplementationOnce(async (_trpc, session: LoginSessionFn) => {
      await session("s-1", sessionKey, salt());
      throw new Error("network");
    });
    const { connect } = renderConnect();

    expect(await connect(opaquePassword)).toBe("unreachable");

    expect(isZero(opaquePassword)).toBe(true);
    expect(isZero(sessionKey)).toBe(true);
  });

  it("wipes the OPAQUE password derived for a connect whose pending reset fails", async () => {
    const opaquePassword = new Uint8Array(32).fill(9);
    deriveOpaquePassword.mockResolvedValueOnce(opaquePassword);
    // The server can't be reached: the trpc client has no recovery routes.
    const getPendingRecovery = vi.fn(async () => sealedReset(null));
    store.active = {
      ...(store.active as object),
      pendingRecovery: true,
      vault: { getVaults, getPendingRecovery },
    };
    const { connect } = renderConnect();

    expect(await connect("hunter2hunter2")).toBe("unreachable");

    expect(deriveOpaquePassword).toHaveBeenCalledWith(
      "hunter2hunter2",
      "alice@example.com",
      undefined,
    );
    expect(getPendingRecovery).toHaveBeenCalledOnce();
    expect(isZero(opaquePassword)).toBe(true);
    expect(loginWithOpaquePassword).not.toHaveBeenCalled();
  });

  it("wipes the OPAQUE password of a connect that joins one in flight", async () => {
    let finish!: () => void;
    loginWithOpaquePassword.mockImplementationOnce(async (_trpc, session: LoginSessionFn) => {
      await session("s-1", sessionKey, salt());
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      throw new OpaqueLoginFailedError();
    });
    const { connect } = renderConnect();
    const first = connect(new Uint8Array(32).fill(9));
    await vi.waitFor(() => expect(finish).toBeDefined());

    const joining = new Uint8Array(32).fill(8);
    const second = connect(joining);
    expect(isZero(joining)).toBe(true);
    finish();

    expect(await Promise.all([first, second])).toEqual(["rejected", "rejected"]);
    expect(isZero(sessionKey)).toBe(true);
  });
});

// ADR 0007 D3: the device's password wrap changes only with a password whose login checked out.
describe("useConnectServer — the device's password wrap", () => {
  const NEW_PASSWORD = "changed on another device";
  const opaque = (fill: number) => new Uint8Array(32).fill(fill);

  function loginWorks() {
    loginWithOpaquePassword.mockImplementation(async (_trpc, session: LoginSessionFn) => {
      await session("s-1", sessionKey, salt());
      return info;
    });
  }

  it("is made new from a typed password it didn't open with, dropping the quick unlock", async () => {
    loginWorks();
    deriveOpaquePassword.mockResolvedValueOnce(opaque(9));
    const { connect } = renderConnect();

    expect(await connect(NEW_PASSWORD)).toBe("online");

    const saved = store.saveAccount.mock.calls[0]?.[1];
    expect(await unwrapAccountKeyWithPassword(NEW_PASSWORD, saved)).toEqual(local.accountKey);
    expect(saved.userKeyPair).toEqual(local.material.userKeyPair);
    expect(store.forgetQuickUnlock).toHaveBeenCalledExactlyOnceWith(local.profile.profileId, {
      keepSession: true,
    });
  });

  it("stays when the typed password opens it", async () => {
    loginWorks();
    deriveOpaquePassword.mockResolvedValueOnce(opaque(9));
    const { connect } = renderConnect();

    expect(await connect(PASSWORD)).toBe("online");

    expect(store.saveAccount.mock.calls[0]?.[1]).toEqual(local.material);
    expect(store.forgetQuickUnlock).not.toHaveBeenCalled();
  });

  it("stays when the typed password's login opens another account key", async () => {
    loginWorks();
    info = { ...info, accountKey: genKey() };
    deriveOpaquePassword.mockResolvedValueOnce(opaque(9));
    const { connect } = renderConnect();

    expect(await connect(NEW_PASSWORD)).toBe("rejected");

    expect(store.saveAccount).not.toHaveBeenCalled();
    expect(store.forgetQuickUnlock).not.toHaveBeenCalled();
  });

  it("is the one kept with the OPAQUE password of an unconfirmed change, never with another's", async () => {
    loginWorks();
    const kept = await wrapGivenAccountKeyForPassword(NEW_PASSWORD, local.accountKey);
    secretsStore.keepOpaquePassword(opaque(9), kept);
    const { connect } = renderConnect();

    expect(await connect(opaque(8))).toBe("online");
    expect(store.saveAccount.mock.calls[0]?.[1]).toEqual(local.material);
    expect(store.forgetQuickUnlock).not.toHaveBeenCalled();

    info = { ...info, accountKey: local.accountKey.slice() };
    expect(await connect(opaque(9))).toBe("online");
    expect(store.saveAccount.mock.calls[1]?.[1]).toEqual({
      ...kept,
      userKeyPair: local.material.userKeyPair,
    });
    expect(store.forgetQuickUnlock).toHaveBeenCalledOnce();
  });
});

// ADR 0008 D4, rule 1: only a checked login changes the stored secret key, to the one it used.
describe("useConnectServer — the secret key", () => {
  const opaque = (fill: number) => new Uint8Array(32).fill(fill);
  const profileId = () => local.profile.profileId;

  function loginWorks() {
    loginWithOpaquePassword.mockImplementation(async (_trpc, session: LoginSessionFn) => {
      await session("s-1", sessionKey, salt());
      return info;
    });
  }

  /** The key each derivation got, copied before the connect wipes it. */
  function recordDerivations() {
    const seen: (Uint8Array | undefined)[] = [];
    deriveOpaquePassword.mockImplementation(async (_password, _email, secretKey) => {
      seen.push(secretKey?.slice());
      return opaque(9);
    });
    return seen;
  }

  it("derives a typed password with the typed key, and stores it once the login checked out", async () => {
    loginWorks();
    const seen = recordDerivations();
    const secretKey = generateSecretKey();
    const typed = secretKey.slice();
    let saved: Uint8Array | undefined;
    store.saveSecretKey.mockImplementation(async (_profileId: string, key: Uint8Array) => {
      saved = key.slice();
    });
    const { connect } = renderConnect();

    expect(await connect(PASSWORD, secretKey)).toBe("online");

    expect(seen).toEqual([typed]);
    expect(store.saveSecretKey).toHaveBeenCalledOnce();
    expect(store.saveSecretKey.mock.calls[0]?.[0]).toBe(profileId());
    expect(saved).toEqual(typed);
    // Stored before the account's wraps; the caller's key stays the caller's.
    expect(store.saveSecretKey.mock.invocationCallOrder[0]).toBeLessThan(
      store.saveAccount.mock.invocationCallOrder[0]!,
    );
    expect(secretKey).toEqual(typed);
  });

  it("deletes the stored key after a login without one", async () => {
    loginWorks();
    const seen = recordDerivations();
    store.loadSecretKey.mockResolvedValue(generateSecretKey());
    const { connect } = renderConnect();

    expect(await connect(PASSWORD, null)).toBe("online");

    expect(seen).toEqual([undefined]);
    expect(store.saveSecretKey).toHaveBeenCalledExactlyOnceWith(profileId(), null);
  });

  it("uses the stored key when none is given, and leaves it as it is", async () => {
    loginWorks();
    const seen = recordDerivations();
    const stored = generateSecretKey();
    store.loadSecretKey.mockImplementation(async () => stored.slice());
    const { connect } = renderConnect();

    expect(await connect(PASSWORD)).toBe("online");

    expect(seen).toEqual([stored]);
    expect(store.saveSecretKey).not.toHaveBeenCalled();
  });

  it.each([
    ["rejected", new OpaqueLoginFailedError()],
    ["unreachable", new Error("network")],
  ])("changes nothing after a %s login", async (result, error) => {
    loginWithOpaquePassword.mockRejectedValue(error);
    recordDerivations();
    const { connect } = renderConnect();

    expect(await connect(PASSWORD, generateSecretKey())).toBe(result);

    expect(store.saveSecretKey).not.toHaveBeenCalled();
  });

  it("reconnects with the key kept with the OPAQUE password, and stores that one", async () => {
    loginWorks();
    const secretKey = generateSecretKey();
    secretsStore.keepOpaquePassword(opaque(7), undefined, secretKey);
    store.loadSecretKey.mockResolvedValue(null);
    let saved: Uint8Array | undefined;
    store.saveSecretKey.mockImplementation(async (_profileId: string, key: Uint8Array) => {
      saved = key.slice();
    });
    const { connect } = renderConnect();

    expect(await connect(secretsStore.copyOpaquePassword()!)).toBe("online");

    expect(deriveOpaquePassword).not.toHaveBeenCalled();
    expect(saved).toEqual(secretKey);
  });

  it("derives a typed password with the key sealed in a pending reset, over the stored one", async () => {
    const seen = recordDerivations();
    const sealed = generateSecretKey();
    store.loadSecretKey.mockResolvedValue(generateSecretKey());
    const getPendingRecovery = vi.fn(async () => sealedReset(sealed));
    store.active = {
      ...(store.active as object),
      pendingRecovery: true,
      vault: { getVaults, getPendingRecovery },
    };
    const { connect } = renderConnect();

    // No recovery routes: the reset stays pending, and nothing is stored.
    expect(await connect(PASSWORD, generateSecretKey())).toBe("unreachable");

    expect(seen).toEqual([sealed]);
    expect(store.saveSecretKey).not.toHaveBeenCalled();
  });

  it("stores nothing for an OPAQUE password it doesn't know the key of", async () => {
    loginWorks();
    secretsStore.keepOpaquePassword(opaque(7), undefined, generateSecretKey());
    const { connect } = renderConnect();

    expect(await connect(opaque(6))).toBe("online");

    expect(store.loadSecretKey).not.toHaveBeenCalled();
    expect(store.saveSecretKey).not.toHaveBeenCalled();
  });

  it("cancels when the vault is locked while the key is stored, saving nothing else", async () => {
    loginWorks();
    recordDerivations();
    store.saveSecretKey.mockImplementationOnce(async () => secretsStore.lock());
    const { connect } = renderConnect();

    expect(await connect(PASSWORD, generateSecretKey())).toBe("cancelled");

    expect(store.saveAccount).not.toHaveBeenCalled();
    expect(attachServer).not.toHaveBeenCalled();
    expect(isZero(sessionKey)).toBe(true);
  });

  it("saves the wrap a floor rekey stored while the key was stored", async () => {
    loginWorks();
    recordDerivations();
    const rekeyed = {
      ...local.material,
      ...(await wrapGivenAccountKeyForPassword(PASSWORD, local.accountKey)),
    };
    store.saveSecretKey.mockImplementationOnce(async () => {
      store.active = { ...(store.active as object), accountKeyMaterial: rekeyed };
    });
    const { connect } = renderConnect();

    expect(await connect(PASSWORD, generateSecretKey())).toBe("online");

    expect(store.saveAccount.mock.calls[0]?.[1]).toEqual(rekeyed);
  });

  it("stores nothing after a device login", async () => {
    const { connectWithDevice } = renderConnect();

    expect(await connectWithDevice(loginThen())).toBe("online");

    expect(store.saveSecretKey).not.toHaveBeenCalled();
  });

  /** An auto reconnect held in its login, which then ends with `outcome`. */
  function heldReconnect(
    connect: ReturnType<typeof useConnectServer>["connect"],
    outcome: Error | null,
  ) {
    let finish!: () => void;
    loginWithOpaquePassword.mockImplementationOnce(async (_trpc, session: LoginSessionFn) => {
      await session("s-0", new Uint8Array(32).fill(4), salt());
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      if (outcome) throw outcome;
      return { ...info, accountKey: local.accountKey.slice() };
    });
    const result = connect(opaque(7));
    return { result, finish: async () => vi.waitFor(() => finish()) };
  }

  it("logs in with a typed key after the reconnect in flight failed, never beside it", async () => {
    loginWorks();
    const seen = recordDerivations();
    const secretKey = generateSecretKey();
    const typed = secretKey.slice();
    const { connect } = renderConnect();
    const auto = heldReconnect(connect, new OpaqueLoginFailedError());

    const second = connect(PASSWORD, secretKey);
    await vi.waitFor(() => expect(loginWithOpaquePassword).toHaveBeenCalledOnce());
    expect(seen).toEqual([]);
    await auto.finish();

    expect(await Promise.all([auto.result, second])).toEqual(["rejected", "online"]);
    expect(seen).toEqual([typed]);
    expect(loginWithOpaquePassword).toHaveBeenCalledTimes(2);
  });

  it("tries a password typed without a key after the reconnect in flight failed, with the stored key", async () => {
    loginWorks();
    const seen = recordDerivations();
    const stored = generateSecretKey();
    store.loadSecretKey.mockImplementation(async () => stored.slice());
    const { connect } = renderConnect();
    const auto = heldReconnect(connect, new OpaqueLoginFailedError());

    const second = connect(PASSWORD);
    await vi.waitFor(() => expect(loginWithOpaquePassword).toHaveBeenCalledOnce());
    expect(seen).toEqual([]);
    await auto.finish();

    expect(await Promise.all([auto.result, second])).toEqual(["rejected", "online"]);
    expect(seen).toEqual([stored]);
    expect(loginWithOpaquePassword).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["with a typed key", generateSecretKey()],
    ["without a key", undefined],
  ])("sends no second login %s when the reconnect in flight got online", async (_, secretKey) => {
    const seen = recordDerivations();
    attachServer.mockImplementation(async (sessionId, sessionKey, authSalt) =>
      secretsStore.unlockSession(sessionId, sessionKey, authSalt),
    );
    const { connect } = renderConnect();
    const auto = heldReconnect(connect, null);

    const second = connect(PASSWORD, secretKey);
    await auto.finish();

    expect(await Promise.all([auto.result, second])).toEqual(["online", "online"]);
    expect(seen).toEqual([]);
    expect(loginWithOpaquePassword).toHaveBeenCalledOnce();
  });
});
