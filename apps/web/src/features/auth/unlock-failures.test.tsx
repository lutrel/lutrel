import { SessionContext } from "@repo/client";
import {
  type ConnectResult,
  canReleaseOpaquePassword,
  useConnectServer,
} from "@repo/client/src/hooks/use-connect-server";
import { useEnrollBiometric } from "@repo/client/src/hooks/use-enroll-biometric";
import { useBiometricRestore, useSessionRestore } from "@repo/client/src/hooks/use-session-restore";
import { useUnlock } from "@repo/client/src/hooks/use-unlock";
import {
  DeviceLoginRejectedError,
  LoginStartFailedError,
  LoginThrottledError,
  LoginUnreachableError,
  loginUser as loginUserCore,
  OpaqueLoginFailedError,
  SecondFactorCancelledError,
  startDeviceLogin,
} from "@repo/client/src/login";
import { SecondFactorPromptProvider } from "@repo/client/src/providers/SecondFactorPromptProvider";
import { openVault } from "@repo/client/src/providers/SessionProvider";
import { finishPendingRecovery, RecoveryFailedError } from "@repo/client/src/recover";
import { unwrapAccountKeyWithPassword } from "@repo/client/src/util/derive-password-kek";
import {
  createUserKeyPair,
  createVault,
  deriveOpaquePassword,
  generateSecretKey,
  genKey,
  getPasswordKekParams,
  SESSION_SIGNED_OUT,
  sealPendingRecovery,
  wrapAccountKey,
} from "@repo/crypto";
import type { MemberVault, PendingRecovery, UserKeyPair } from "@repo/schema";
import {
  clearLoginBundle,
  hasLoginBundle,
  type LocalProfile,
  type LoginBundle,
  loadLoginBundle,
  type ProfileMode,
  persistLoginBundle,
  secretsStore,
} from "@repo/store";
import { fromString, toBase64 } from "@repo/util";
import { act, renderHook, waitFor } from "@testing-library/react";
import { TRPCClientError } from "@trpc/client";
import type { ContextType, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeStore, profileEntry } from "@/test/fake-store";

// Real hooks and the real secretsStore; only I/O at the edges is replaced.
vi.mock("@repo/store", async (importActual) => ({
  ...(await importActual<object>()),
  isPersistentLoginAvailable: () => true,
  loadLoginBundle: vi.fn(),
  hasLoginBundle: vi.fn(),
  clearLoginBundle: vi.fn(),
  persistLoginBundle: vi.fn(),
}));
vi.mock("@repo/crypto", async (importActual) => ({
  ...(await importActual<object>()),
  authenticateBiometric: vi.fn(),
  enrollBiometric: vi.fn(),
}));
vi.mock("@repo/client/src/login", async () => ({
  ...(await (await import("@/test/login-mock")).loginMocks()),
  startDeviceLogin: vi.fn(),
}));
vi.mock("@repo/client/src/recover", async (importActual) => ({
  ...(await importActual<object>()),
  finishPendingRecovery: vi.fn(),
}));
const { derive } = vi.hoisted(() => ({ derive: vi.fn() }));
vi.mock("@repo/crypto/services/argon2-worker-service", () => ({
  argon2WorkerService: { derive },
}));
vi.mock("@repo/crypto/services/decrypt-worker-service", () => ({
  decryptWorkerService: { init: vi.fn() },
}));

const trpcClient = {
  login: { logout: { mutate: vi.fn() } },
  user: { heartbeat: { query: vi.fn() }, registerDeviceCredential: { mutate: vi.fn() } },
};
vi.mock("@repo/client/src/util/trpc", () => ({
  useTRPC: () => ({}),
  useTRPCClient: () => trpcClient,
}));

const passwordKeys = {
  passwordKekParams: getPasswordKekParams(),
  passwordKekSalt: "salt",
  encryptedAccountKey: "enc",
  accountKeyEncryptionNonce: "nonce",
};

const recoveryWrap = {
  recoveryKekSalt: "recovery-salt",
  encryptedAccountKeyRecovery: "recovery-wrap",
  accountKeyEncryptionNonceRecovery: "recovery-nonce",
};

const ALICE: LocalProfile = {
  profileId: "profile-alice",
  mode: "linked",
  email: "alice@example.com",
  userId: "user-alice",
};
const BOB: LocalProfile = {
  profileId: "profile-bob",
  mode: "linked",
  email: "bob@example.com",
  userId: "user-bob",
};

const store = createFakeStore();
vi.mock("@repo/client/src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store,
}));

const preferences = new Map<string, string>();
vi.mock("@repo/client/src/providers/PreferencesProvider", async (importActual) => ({
  ...(await importActual<object>()),
  usePreferences: () => ({
    get: (key: string) => preferences.get(key) ?? null,
    set: (key: string, value: string) => void preferences.set(key, value),
    remove: (key: string) => void preferences.delete(key),
  }),
}));

const B64_32 = toBase64(new Uint8Array(32));

function keyring() {
  const accountKey = genKey();
  const wraps: MemberVault[] = [
    { ...createVault(accountKey, { name: "Personal" }), kind: "personal", role: "owner" },
  ];
  return { accountKey, wraps, userKeyPair: createUserKeyPair(accountKey) };
}

const session = {
  networkOffline: false,
  restoreLogin: vi.fn(
    (
      _mode: ProfileMode,
      bundle: LoginBundle,
      wraps: readonly MemberVault[],
      keyPair: UserKeyPair,
    ) => {
      secretsStore.restoreSession(bundle);
      openVault(wraps, keyPair);
    },
  ),
  unlockWithAccountKey: vi.fn(
    (
      _mode: ProfileMode,
      accountKey: Uint8Array,
      wraps: readonly MemberVault[],
      keyPair: UserKeyPair,
    ) => {
      secretsStore.unlockWithAccountKey(accountKey);
      openVault(wraps, keyPair);
    },
  ),
  unlockVault: vi.fn(
    (
      _mode: ProfileMode,
      kek: Uint8Array,
      encrypted: string,
      nonce: string,
      wraps: readonly MemberVault[],
      keyPair: UserKeyPair,
      opaquePassword?: Uint8Array,
      secretKey?: Uint8Array | null,
    ) => {
      secretsStore.unlockAccount(kek, encrypted, nonce);
      openVault(wraps, keyPair);
      if (opaquePassword) secretsStore.keepOpaquePassword(opaquePassword, undefined, secretKey);
    },
  ),
  lock: vi.fn(() => secretsStore.lock()),
  detachServer: vi.fn(() => secretsStore.detachServer()),
  attachServer: vi.fn(async (sessionId: string, sessionKey: Uint8Array, salt: Uint8Array) => {
    await secretsStore.unlockSession(sessionId, sessionKey, salt);
  }),
} as unknown as ContextType<typeof SessionContext>;

function wrapper({ children }: { children: ReactNode }) {
  return <SessionContext.Provider value={session}>{children}</SessionContext.Provider>;
}

function unauthorized(message = "UNAUTHORIZED") {
  return TRPCClientError.from({
    error: {
      code: -32001,
      message,
      data: { code: "UNAUTHORIZED", httpStatus: 401 },
    },
  });
}

beforeEach(() => {
  secretsStore.lock();
  Object.assign(store, {
    profiles: [profileEntry(ALICE)],
    profile: ALICE,
    accountKeyMaterial: null,
    biometricKeyMaterial: {},
    needsBiometricEnroll: false,
    pendingRecovery: false,
  });
  store.vault.getProfile.mockResolvedValue(ALICE);
  store.vault.getPendingRecovery.mockResolvedValue(null);
  trpcClient.user.heartbeat.query.mockResolvedValue({ ok: true });
});

/** A bundle + the local key material it opens. */
function persisted({ server = true } = {}) {
  const { accountKey, wraps, userKeyPair } = keyring();
  store.vault.getVaults.mockResolvedValue(wraps);
  store.accountKeyMaterial = { ...passwordKeys, userKeyPair };
  const bundle: LoginBundle = {
    accountKeyB64: toBase64(accountKey),
    ...(server && {
      server: { sessionId: "sid", authKeyB64: B64_32, authSaltB64: B64_32 },
    }),
  };
  vi.mocked(loadLoginBundle).mockResolvedValue(bundle);
  return { userKeyPair, wraps };
}

describe("useSessionRestore", () => {
  async function restore() {
    const { result } = renderHook(() => useSessionRestore(), { wrapper });
    await act(() => result.current.tryRestore());
    return result.current.status;
  }

  it("falls back to the password unlock for a bundle from an older app version", async () => {
    vi.mocked(loadLoginBundle).mockResolvedValue({
      sessionId: "sid",
      authKeyB64: B64_32,
      authSaltB64: B64_32,
      vaultKeyB64: B64_32,
    } as unknown as LoginBundle);

    expect(await restore()).toBe("needs-login");
    expect(clearLoginBundle).toHaveBeenCalledWith(ALICE.profileId);
    expect(trpcClient.user.heartbeat.query).not.toHaveBeenCalled();
    expect(secretsStore.hasServerSession).toBe(false);
  });

  it("restores the last used profile's bundle only", async () => {
    persisted();

    expect(await restore()).toBe("restored");
    expect(loadLoginBundle).toHaveBeenCalledWith(ALICE.profileId);
  });

  it("asks for the password without any profile on the device", async () => {
    persisted();
    Object.assign(store, { profiles: [], profile: null });

    expect(await restore()).toBe("needs-login");
    expect(loadLoginBundle).not.toHaveBeenCalled();
    expect(secretsStore.isVaultUnlocked).toBe(false);
  });

  it("waits for the profile list before restoring", async () => {
    persisted();
    store.loaded = false;
    try {
      const { result } = renderHook(() => useSessionRestore(), { wrapper });
      await act(() => result.current.tryRestore());
      expect(result.current.status).toBe("restoring");
      expect(loadLoginBundle).not.toHaveBeenCalled();
    } finally {
      store.loaded = true;
    }
  });

  it("falls back to the password unlock when the profile holds no key material", async () => {
    persisted();
    store.accountKeyMaterial = null;

    expect(await restore()).toBe("needs-login");
    expect(clearLoginBundle).toHaveBeenCalledWith(ALICE.profileId);
    expect(secretsStore.isVaultUnlocked).toBe(false);
  });

  it("falls back to the password unlock when the cached vault keys don't open", async () => {
    persisted();
    vi.mocked(loadLoginBundle).mockResolvedValue({
      accountKeyB64: toBase64(genKey()), // not the key the wraps were made with
      server: { sessionId: "sid", authKeyB64: B64_32, authSaltB64: B64_32 },
    });

    expect(await restore()).toBe("needs-login");
    expect(clearLoginBundle).toHaveBeenCalledTimes(1);
    expect(secretsStore.hasServerSession).toBe(false);
    expect(secretsStore.isVaultUnlocked).toBe(false);
  });

  it("falls back to the password unlock when the cached keypair isn't the user's", async () => {
    const { userKeyPair } = persisted();
    store.accountKeyMaterial = {
      ...passwordKeys,
      userKeyPair: { ...userKeyPair, publicKey: createUserKeyPair(genKey()).publicKey },
    };

    expect(await restore()).toBe("needs-login");
    expect(clearLoginBundle).toHaveBeenCalledTimes(1);
    expect(secretsStore.isVaultUnlocked).toBe(false);
    expect(secretsStore.userPublicKey).toBeUndefined();
  });

  it("restores the vault and the server session, then checks the session", async () => {
    const { userKeyPair } = persisted();

    expect(await restore()).toBe("restored");
    expect(clearLoginBundle).not.toHaveBeenCalled();
    expect(secretsStore.isVaultUnlocked).toBe(true);
    expect(secretsStore.userPublicKey).toBe(userKeyPair.publicKey);
    expect(vi.mocked(session.restoreLogin).mock.calls[0]?.[0]).toBe("linked");
    expect(trpcClient.user.heartbeat.query).toHaveBeenCalledTimes(1);
    expect(secretsStore.hasServerSession).toBe(true);
  });

  it("goes offline, not to the login, when the server rejects the session", async () => {
    persisted();
    trpcClient.user.heartbeat.query.mockRejectedValue(unauthorized());

    expect(await restore()).toBe("restored");
    expect(session.detachServer).toHaveBeenCalledTimes(1);
    expect(secretsStore.isVaultUnlocked).toBe(true);
    expect(secretsStore.hasServerSession).toBe(false);
    // The dead session isn't restored again next time.
    expect(persistLoginBundle).toHaveBeenCalledWith(ALICE.profileId, {
      accountKeyB64: expect.any(String),
    });
  });

  it("keeps the session on a network error", async () => {
    persisted();
    trpcClient.user.heartbeat.query.mockRejectedValue(new TypeError("Network request failed"));

    expect(await restore()).toBe("restored");
    expect(session.detachServer).not.toHaveBeenCalled();
    expect(secretsStore.hasServerSession).toBe(true);
  });

  it("restores a bundle without a server session without asking the server", async () => {
    persisted({ server: false });

    expect(await restore()).toBe("restored");
    expect(trpcClient.user.heartbeat.query).not.toHaveBeenCalled();
    expect(secretsStore.isVaultUnlocked).toBe(true);
  });
});

describe("useBiometricRestore", () => {
  async function render() {
    const hook = renderHook(() => useBiometricRestore(), { wrapper });
    await waitFor(() => expect(hasLoginBundle).toHaveBeenCalled());
    return hook.result;
  }

  it("is unavailable without a persisted login", async () => {
    persisted();
    vi.mocked(hasLoginBundle).mockResolvedValue(false);

    const result = await render();
    expect(result.current.available).toBe(false);
  });

  it("unlocks the vault from the persisted login", async () => {
    persisted();
    vi.mocked(hasLoginBundle).mockResolvedValue(true);

    const result = await render();
    await waitFor(() => expect(result.current.available).toBe(true));
    await act(async () => {
      expect(await result.current.unlock()).toBe("restored");
    });
    expect(secretsStore.isVaultUnlocked).toBe(true);
  });

  it("stays available when the prompt is cancelled", async () => {
    persisted();
    vi.mocked(loadLoginBundle).mockResolvedValue(null);
    vi.mocked(hasLoginBundle).mockResolvedValue(true);

    const result = await render();
    await act(async () => {
      expect(await result.current.unlock()).toBe("cancelled");
    });
    expect(result.current.available).toBe(true);
    expect(clearLoginBundle).not.toHaveBeenCalled();
  });

  it("reports a session signed out from another device", async () => {
    persisted();
    vi.mocked(hasLoginBundle).mockResolvedValue(true);
    trpcClient.user.heartbeat.query.mockRejectedValue(unauthorized(SESSION_SIGNED_OUT));

    const result = await render();
    await act(async () => {
      expect(await result.current.unlock()).toBe("signed-out");
    });
    expect(store.signedOut).toHaveBeenCalledTimes(1);
  });

  it("drops the button when the persisted login no longer opens the vault", async () => {
    persisted();
    vi.mocked(loadLoginBundle).mockResolvedValue({ accountKeyB64: toBase64(genKey()) });
    vi.mocked(hasLoginBundle).mockResolvedValue(true);

    const result = await render();
    vi.mocked(clearLoginBundle).mockImplementationOnce(async () => {
      vi.mocked(hasLoginBundle).mockResolvedValue(false);
    });
    await act(async () => {
      expect(await result.current.unlock()).toBe("unavailable");
    });
    expect(result.current.available).toBe(false);
    expect(secretsStore.isVaultUnlocked).toBe(false);
  });
});

describe("biometricUnlock", () => {
  const DEVICE_MATERIAL = {
    biometricEncryptedAccountKey: "bak",
    biometricNonce: "bn",
    credentialId: "cred",
    prfSalt: "prf",
    biometricDeviceLogin: "1",
  };

  it("fails without touching the server when the vault keys don't open", async () => {
    const { authenticateBiometric } = await import("@repo/crypto");
    const { wraps, userKeyPair } = keyring();
    vi.mocked(authenticateBiometric).mockResolvedValue({
      accountKey: genKey(), // not the key the wraps were made with
    });
    store.accountKeyMaterial = { ...passwordKeys, userKeyPair };
    store.vault.getVaults.mockResolvedValue(wraps);

    const { result } = renderHook(() => useUnlock(), { wrapper });
    await act(async () => {
      await expect(result.current.biometricUnlock()).rejects.toThrow();
    });

    expect(loginUserCore).not.toHaveBeenCalled();
    expect(secretsStore.isVaultUnlocked).toBe(false);
    await waitFor(() => expect(result.current.unlockError).toBe("failed"));
  });

  it("signs the device login with the same prompt, then attaches the server session", async () => {
    const { authenticateBiometric } = await import("@repo/crypto");
    const { accountKey, wraps, userKeyPair } = keyring();
    const challenge = new Uint8Array(32).fill(3);
    const assertion = { authenticatorData: "ad", clientDataJSON: "cd", signature: "sig" };
    vi.mocked(authenticateBiometric).mockResolvedValue({ accountKey, assertion });
    const finish = vi.fn(async (_assertion, attach: Parameters<typeof loginUserCore>[1]) => {
      await attach("live-session", new Uint8Array(32).fill(5), new Uint8Array(32));
      return {
        email: "alice@example.com",
        userId: ALICE.userId,
        recoveryKeys: recoveryWrap,
        vaultKeys: wraps,
        userKeyPair,
      };
    });
    const discard = vi.fn();
    vi.mocked(startDeviceLogin).mockResolvedValue({
      challenge,
      startedAt: Date.now(),
      finish,
      discard,
    });
    store.biometricKeyMaterial = DEVICE_MATERIAL;
    store.accountKeyMaterial = { ...passwordKeys, userKeyPair };
    store.vault.getVaults.mockResolvedValue(wraps);

    const { result } = renderHook(() => useUnlock(), { wrapper });
    await act(() => result.current.biometricUnlock());

    expect(authenticateBiometric).toHaveBeenCalledWith(DEVICE_MATERIAL, challenge);
    expect(secretsStore.isVaultUnlocked).toBe(true);
    await waitFor(() => expect(secretsStore.hasServerSession).toBe(true));
    expect(finish.mock.calls[0]?.[0]).toBe(assertion);
    expect(store.saveAccount).toHaveBeenCalledTimes(1);
    expect(loginUserCore).not.toHaveBeenCalled();
    await waitFor(() => expect(discard).toHaveBeenCalled());
    expect(store.forgetQuickUnlock).not.toHaveBeenCalled();
  });

  it("forgets the enrollment when the server refuses its credential", async () => {
    const { authenticateBiometric } = await import("@repo/crypto");
    const { accountKey, wraps, userKeyPair } = keyring();
    vi.mocked(authenticateBiometric).mockResolvedValue({ accountKey });
    vi.mocked(startDeviceLogin).mockRejectedValue(new DeviceLoginRejectedError());
    store.biometricKeyMaterial = DEVICE_MATERIAL;
    store.accountKeyMaterial = { ...passwordKeys, userKeyPair };
    store.vault.getVaults.mockResolvedValue(wraps);

    const { result } = renderHook(() => useUnlock(), { wrapper });
    await act(() => result.current.biometricUnlock());

    expect(secretsStore.isVaultUnlocked).toBe(true);
    await waitFor(() => expect(store.forgetQuickUnlock).toHaveBeenCalled());
  });

  it("opens the vault offline when the server can't start the device login", async () => {
    const { authenticateBiometric } = await import("@repo/crypto");
    const { accountKey, wraps, userKeyPair } = keyring();
    vi.mocked(authenticateBiometric).mockResolvedValue({ accountKey });
    vi.mocked(startDeviceLogin).mockRejectedValue(new LoginUnreachableError());
    store.biometricKeyMaterial = DEVICE_MATERIAL;
    store.accountKeyMaterial = { ...passwordKeys, userKeyPair };
    store.vault.getVaults.mockResolvedValue(wraps);

    const { result } = renderHook(() => useUnlock(), { wrapper });
    await act(() => result.current.biometricUnlock());

    expect(authenticateBiometric).toHaveBeenCalledWith(DEVICE_MATERIAL, undefined);
    expect(secretsStore.isVaultUnlocked).toBe(true);
    expect(secretsStore.hasServerSession).toBe(false);
  });
});

describe("useEnrollBiometric", () => {
  const MATERIAL = {
    biometricEncryptedAccountKey: "bak",
    biometricNonce: "bn",
    credentialId: "cred",
    prfSalt: "prf",
  };
  const PUBLIC_KEY = { publicKey: "spki", algorithm: -7 };

  async function unlocked({ online }: { online: boolean }) {
    const { accountKey, wraps, userKeyPair } = keyring();
    session.unlockWithAccountKey("linked", accountKey.slice(), wraps, userKeyPair);
    store.vault.getVaults.mockResolvedValue(wraps);
    store.accountKeyMaterial = { ...passwordKeys, userKeyPair };
    if (online) await session.attachServer("sid", new Uint8Array(32).fill(5), new Uint8Array(32));
    return { accountKey, wraps, userKeyPair };
  }

  async function enroll() {
    const { result } = renderHook(() => useEnrollBiometric(), { wrapper });
    await act(() => result.current.enroll());
  }

  it("registers a linked profile's credential and stores only the wrapped account key", async () => {
    const { enrollBiometric } = await import("@repo/crypto");
    vi.mocked(enrollBiometric).mockResolvedValue({
      material: MATERIAL,
      devicePublicKey: PUBLIC_KEY,
    });
    await unlocked({ online: true });

    await enroll();

    expect(trpcClient.user.registerDeviceCredential.mutate).toHaveBeenCalledWith({
      credentialId: "cred",
      ...PUBLIC_KEY,
    });
    expect(store.saveBiometricKeyMaterial).toHaveBeenCalledWith({
      ...MATERIAL,
      biometricDeviceLogin: "1",
    });
    const exported = vi.mocked(enrollBiometric).mock.calls[0]?.[0] as Uint8Array;
    expect(exported.every((b) => b === 0)).toBe(true);
  });

  it("logs in with the kept OPAQUE password first when not online yet", async () => {
    const { enrollBiometric } = await import("@repo/crypto");
    vi.mocked(enrollBiometric).mockResolvedValue({
      material: MATERIAL,
      devicePublicKey: PUBLIC_KEY,
    });
    const { accountKey, wraps, userKeyPair } = await unlocked({ online: false });
    secretsStore.keepOpaquePassword(genKey());
    vi.mocked(loginUserCore).mockImplementation(async (_trpc, attach) => {
      await attach("live-session", new Uint8Array(32).fill(5), new Uint8Array(32));
      return {
        email: "alice@example.com",
        userId: ALICE.userId,
        password: "pw",
        accountKey: accountKey.slice(),
        recoveryKeys: recoveryWrap,
        vaultKeys: wraps,
        userKeyPair,
      };
    });

    await enroll();

    expect(secretsStore.hasServerSession).toBe(true);
    expect(trpcClient.user.registerDeviceCredential.mutate).toHaveBeenCalledTimes(1);
    expect(secretsStore.hasOpaquePassword).toBe(false);
  });

  it("stores nothing when the browser gives no public key", async () => {
    const { enrollBiometric } = await import("@repo/crypto");
    vi.mocked(enrollBiometric).mockResolvedValue({ material: MATERIAL });
    await unlocked({ online: true });

    const { result } = renderHook(() => useEnrollBiometric(), { wrapper });
    await act(async () => {
      await expect(result.current.enroll()).rejects.toThrow();
    });

    expect(trpcClient.user.registerDeviceCredential.mutate).not.toHaveBeenCalled();
    expect(store.saveBiometricKeyMaterial).not.toHaveBeenCalled();
  });

  it("enrolls a local profile on the device only", async () => {
    const { enrollBiometric } = await import("@repo/crypto");
    vi.mocked(enrollBiometric).mockResolvedValue({ material: MATERIAL });
    store.profile = { profileId: ALICE.profileId, mode: "local", email: null, userId: null };
    await unlocked({ online: false });

    await enroll();

    expect(trpcClient.user.registerDeviceCredential.mutate).not.toHaveBeenCalled();
    expect(store.saveBiometricKeyMaterial).toHaveBeenCalledWith(MATERIAL);
  });
});

describe("useConnectServer", () => {
  /** An unlocked linked vault and a server login that hands out `userId`'s keys. */
  function unlockedVault({ userId = "user-alice" }: { userId?: string } = {}) {
    const { accountKey, wraps, userKeyPair } = keyring();
    secretsStore.unlockWithAccountKey(accountKey.slice());
    secretsStore.loadVaultKeys(wraps);
    store.vault.getVaults.mockResolvedValue(wraps);
    // The typed password opens the stored wrap: the mocked Argon2 hands out its KEK.
    const kek = genKey();
    derive.mockImplementation(async () => kek.slice());
    const [encryptedAccountKey, accountKeyEncryptionNonce] = wrapAccountKey(kek, accountKey);
    store.accountKeyMaterial = {
      ...passwordKeys,
      encryptedAccountKey,
      accountKeyEncryptionNonce,
      userKeyPair,
    };
    vi.mocked(loginUserCore).mockImplementation(async (_trpc, attach) => {
      await attach("live-session", new Uint8Array(32).fill(5), new Uint8Array(32));
      return {
        email: "alice@example.com",
        userId,
        password: "pw",
        accountKey: accountKey.slice(),
        recoveryKeys: recoveryWrap,
        vaultKeys: wraps,
        userKeyPair,
      };
    });
    return { accountKey };
  }

  function renderConnect() {
    return renderHook(() => useConnectServer(), { wrapper }).result;
  }

  async function connectOnce(password = "pw") {
    const result = renderConnect();
    let outcome: ConnectResult | undefined;
    await act(async () => {
      outcome = await result.current.connect(password);
    });
    return outcome;
  }

  it("attaches the session after storing the account's key material", async () => {
    unlockedVault();

    expect(await connectOnce()).toBe("online");
    expect(store.saveAccount).toHaveBeenCalledTimes(1);
    expect(store.saveAccount.mock.calls[0]?.[0]).toBe(ALICE.profileId);
    expect(session.attachServer).toHaveBeenCalledTimes(1);
    expect(vi.mocked(store.saveAccount).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(session.attachServer).mock.invocationCallOrder[0] ?? 0,
    );
    expect(secretsStore.hasServerSession).toBe(true);
  });

  it("refuses keys that don't open this vault, storing nothing", async () => {
    unlockedVault();
    const foreign = keyring();
    vi.mocked(loginUserCore).mockImplementation(async (_trpc, attach) => {
      await attach("live-session", new Uint8Array(32).fill(5), new Uint8Array(32));
      return {
        email: "alice@example.com",
        userId: ALICE.userId,
        password: "pw",
        accountKey: foreign.accountKey,
        recoveryKeys: recoveryWrap,
        vaultKeys: foreign.wraps,
        userKeyPair: foreign.userKeyPair,
      };
    });

    expect(await connectOnce()).toBe("rejected");
    expect(store.saveAccount).not.toHaveBeenCalled();
    expect(session.attachServer).not.toHaveBeenCalled();
  });

  it("runs one OPAQUE login when the unlock and the auto-reconnect both connect", async () => {
    unlockedVault();
    const { result } = renderHook(
      () => ({ unlock: useConnectServer(), reconnect: useConnectServer() }),
      { wrapper },
    );
    let outcomes: ConnectResult[] = [];
    await act(async () => {
      outcomes = await Promise.all([
        result.current.unlock.connect(genKey()),
        result.current.reconnect.connect(genKey()),
      ]);
    });

    expect(outcomes).toEqual(["online", "online"]);
    expect(loginUserCore).toHaveBeenCalledTimes(1);
  });

  it("never attaches a session of another account, so nothing syncs with it", async () => {
    unlockedVault({ userId: "user-alice-reregistered" });

    expect(await connectOnce()).toBe("rejected");
    expect(session.attachServer).not.toHaveBeenCalled();
    expect(secretsStore.hasServerSession).toBe(false);
    expect(store.saveAccount).not.toHaveBeenCalled();
  });

  it("asks the app's second-factor prompt, and attaches nothing when it's closed", async () => {
    unlockedVault();
    const prompt = vi.fn(async () => null);
    vi.mocked(loginUserCore).mockImplementation(async (_trpc, _attach, _email, _pw, ask) => {
      if ((await ask!({ invalid: false })) === null) throw new SecondFactorCancelledError();
      throw new Error("unreachable");
    });
    const result = renderHook(() => useConnectServer(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        wrapper({
          children: (
            <SecondFactorPromptProvider prompt={prompt}>{children}</SecondFactorPromptProvider>
          ),
        }),
    }).result;

    let outcome: ConnectResult | undefined;
    await act(async () => {
      outcome = await result.current.connect("pw");
    });
    expect(outcome).toBe("second_factor");
    expect(prompt).toHaveBeenCalledOnce();
    expect(session.attachServer).not.toHaveBeenCalled();
    // The OPAQUE password stays for a connect by hand.
    expect(canReleaseOpaquePassword("second_factor", false)).toBe(false);
  });

  it("attaches nothing without a linked profile", async () => {
    unlockedVault();
    store.profile = { profileId: "p-local", mode: "local", email: null, userId: null };

    expect(await connectOnce()).toBe("cancelled");
    expect(loginUserCore).not.toHaveBeenCalled();
  });

  it("attaches nothing when the vault was locked while the login ran", async () => {
    unlockedVault();
    const login = vi.mocked(loginUserCore).getMockImplementation()!;
    vi.mocked(loginUserCore).mockImplementation(async (...args) => {
      const info = await login(...args);
      secretsStore.lock(); // the user locks (or signs out) mid-connect
      return info;
    });

    expect(await connectOnce()).toBe("cancelled");
    expect(session.attachServer).not.toHaveBeenCalled();
    expect(secretsStore.hasServerSession).toBe(false);
    expect(store.saveAccount).not.toHaveBeenCalled();
  });

  it("doesn't hand a connect from before a lock to the next unlock", async () => {
    unlockedVault();
    let release!: () => void;
    const login = vi.mocked(loginUserCore).getMockImplementation()!;
    vi.mocked(loginUserCore).mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return await login(...args);
    });
    const result = renderConnect();

    let stale: Promise<ConnectResult> | undefined;
    act(() => {
      stale = result.current.connect("pw");
    });
    await waitFor(() => expect(loginUserCore).toHaveBeenCalledOnce());
    secretsStore.lock();
    unlockedVault();
    let fresh: ConnectResult | undefined;
    await act(async () => {
      const next = result.current.connect("pw");
      release();
      fresh = await next;
    });

    expect(await stale).toBe("cancelled");
    expect(fresh).toBe("online");
    expect(loginUserCore).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["rejected", new OpaqueLoginFailedError()],
    ["throttled", new LoginThrottledError()],
    ["unreachable", new LoginUnreachableError()],
    ["unreachable", new LoginStartFailedError()],
  ] as const)("reports %s for a failed login", async (expected, error) => {
    unlockedVault();
    vi.mocked(loginUserCore).mockRejectedValue(error);

    expect(await connectOnce()).toBe(expected);
    expect(session.attachServer).not.toHaveBeenCalled();
  });

  describe("with a password reset made offline", () => {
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

    function withPendingReset() {
      const { accountKey } = unlockedVault();
      store.pendingRecovery = true;
      store.vault.getPendingRecovery.mockResolvedValue(
        sealPendingRecovery(accountKey, fromString(JSON.stringify(pending))),
      );
    }

    it("finishes it on the server before logging in with the new password", async () => {
      withPendingReset();

      expect(await connectOnce()).toBe("online");
      expect(finishPendingRecovery).toHaveBeenCalledWith(
        trpcClient,
        ALICE.email,
        expect.any(Uint8Array),
        pending,
        expect.any(Function),
      );
      expect(store.clearPendingRecovery).toHaveBeenCalledWith(ALICE.profileId);
      expect(vi.mocked(finishPendingRecovery).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(loginUserCore).mock.invocationCallOrder[0] ?? 0,
      );
    });

    it("stores the key sealed in it once the server takes it, before clearing it", async () => {
      const secretKey = generateSecretKey();
      const { accountKey } = unlockedVault();
      store.pendingRecovery = true;
      const sealed = { ...pending, secretKey: toBase64(secretKey) };
      store.vault.getPendingRecovery.mockResolvedValue(
        sealPendingRecovery(accountKey, fromString(JSON.stringify(sealed))),
      );

      expect(await connectOnce()).toBe("online");
      expect(store.secretKeys.get(ALICE.profileId)).toEqual(secretKey);
      expect(store.saveSecretKey.mock.invocationCallOrder[0]).toBeLessThan(
        store.clearPendingRecovery.mock.invocationCallOrder[0]!,
      );
      store.secretKeys.clear();
    });

    it("stores no key when the server refuses it", async () => {
      const { accountKey } = unlockedVault();
      store.pendingRecovery = true;
      const sealed = { ...pending, secretKey: toBase64(generateSecretKey()) };
      store.vault.getPendingRecovery.mockResolvedValue(
        sealPendingRecovery(accountKey, fromString(JSON.stringify(sealed))),
      );
      vi.mocked(finishPendingRecovery).mockRejectedValueOnce(new RecoveryFailedError());
      // Refused for real (recovered elsewhere): the new password fails the login as well.
      vi.mocked(loginUserCore).mockRejectedValue(new OpaqueLoginFailedError());

      expect(await connectOnce()).toBe("rejected");
      expect(store.clearPendingRecovery).toHaveBeenCalledWith(ALICE.profileId);
      expect(store.saveSecretKey).not.toHaveBeenCalled();
    });

    it("drops it when the server refuses, and logs in as it stands", async () => {
      withPendingReset();
      vi.mocked(finishPendingRecovery).mockRejectedValueOnce(new RecoveryFailedError());

      expect(await connectOnce()).toBe("online");
      expect(store.clearPendingRecovery).toHaveBeenCalledWith(ALICE.profileId);
      expect(loginUserCore).toHaveBeenCalled();
    });

    it.each([
      ["unreachable", new LoginUnreachableError()],
      ["throttled", new LoginThrottledError()],
    ] as const)("keeps it for the next connect when %s", async (expected, error) => {
      withPendingReset();
      vi.mocked(finishPendingRecovery).mockRejectedValueOnce(error);

      expect(await connectOnce()).toBe(expected);
      expect(store.clearPendingRecovery).not.toHaveBeenCalled();
      expect(loginUserCore).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["online", false, true],
    ["rejected", false, true],
    ["online", true, false],
    ["throttled", false, false],
    ["unreachable", false, false],
    ["cancelled", false, false],
  ] as const)(
    "a %s connect (enrollment pending: %s) releases the OPAQUE password: %s",
    (result, enroll, release) => {
      expect(canReleaseOpaquePassword(result, enroll)).toBe(release);
    },
  );
});

describe("unlock: which profile?", () => {
  /** A login result for a fresh account, and the wrap under the KEK the mocked Argon2 hands out. */
  function account() {
    const kek = genKey();
    const { accountKey, wraps, userKeyPair } = keyring();
    const [encryptedAccountKey, accountKeyEncryptionNonce] = wrapAccountKey(kek, accountKey);
    const passwordWrap = {
      // Current params: no background rekey kicks in.
      passwordKekParams: getPasswordKekParams(),
      passwordKekSalt: toBase64(genKey()),
      encryptedAccountKey,
      accountKeyEncryptionNonce,
    };
    derive.mockImplementation(async () => kek.slice());
    return { accountKey, passwordWrap, wraps, userKeyPair };
  }

  async function unlockWith(
    keys: Omit<ReturnType<typeof account>, "accountKey"> & { accountKey: Uint8Array | null },
    userId = "user-alice",
  ) {
    const { result } = renderHook(() => useUnlock(), { wrapper });
    let unlocked = false;
    await act(async () => {
      unlocked = await result.current.unlock({
        email: "Alice@Example.com",
        userId,
        password: "pw",
        accountKey: keys.accountKey,
        recoveryKeys: recoveryWrap,
        vaultKeys: keys.wraps,
        userKeyPair: keys.userKeyPair,
      });
    });
    return { unlocked, error: result.current.unlockError };
  }

  it("adds a profile for an account new to this device", async () => {
    const keys = account();
    const accountKey = keys.accountKey.slice();
    Object.assign(store, { profiles: [], profile: null });

    expect((await unlockWith(keys)).unlocked).toBe(true);
    expect(store.openAccountProfile).toHaveBeenCalledWith(
      { userId: ALICE.userId, email: "alice@example.com" },
      {
        passwordKekParams: expect.any(Object),
        passwordKekSalt: expect.any(String),
        encryptedAccountKey: expect.any(String),
        accountKeyEncryptionNonce: expect.any(String),
        userKeyPair: keys.userKeyPair,
      },
      keys.wraps,
      recoveryWrap,
      expect.any(Uint8Array),
    );
    // The device's own wrap, made from the typed password, opens what the server's wrap did.
    const material = store.openAccountProfile.mock.calls[0]![1];
    expect(await unwrapAccountKeyWithPassword("pw", material)).toEqual(accountKey);
    expect(store.profiles).toHaveLength(1);
    expect(secretsStore.isVaultUnlocked).toBe(true);
    expect(store.forgetQuickUnlock).not.toHaveBeenCalled();
  });

  it("drops the quick unlock of a profile whose password was changed elsewhere", async () => {
    expect((await unlockWith(account())).unlocked).toBe(true);
    expect(store.forgetQuickUnlock).toHaveBeenCalledExactlyOnceWith(ALICE.profileId, {
      keepSession: true,
    });
  });

  it("stores nothing and revokes the session when the server's wrap didn't open", async () => {
    await secretsStore.unlockSession("live-session", genKey(), genKey());

    const { unlocked, error } = await unlockWith({ ...account(), accountKey: null });

    expect(unlocked).toBe(false);
    expect(error).toBe("failed");
    expect(store.openAccountProfile).not.toHaveBeenCalled();
    expect(store.forgetQuickUnlock).not.toHaveBeenCalled();
    expect(secretsStore.hasServerSession).toBe(false);
  });

  it("opens the account's own profile, leaving the active one's data alone", async () => {
    const keys = account();
    store.profiles = [profileEntry(ALICE), profileEntry(BOB)];
    store.profile = BOB;

    expect((await unlockWith(keys)).unlocked).toBe(true);
    expect(store.profile?.profileId).toBe(ALICE.profileId);
    expect(store.profiles).toHaveLength(2);
    expect(store.removeProfile).not.toHaveBeenCalled();
  });

  it("gives an email that now belongs to another account a profile of its own", async () => {
    const keys = account();

    expect((await unlockWith(keys, "user-alice-reregistered")).unlocked).toBe(true);
    expect(store.profile?.profileId).not.toBe(ALICE.profileId);
    expect(store.profiles.map((p) => p.userId)).toEqual([ALICE.userId, "user-alice-reregistered"]);
  });

  it("adds an account next to a vault without one", async () => {
    const keys = account();
    const local = { profileId: "p-local", mode: "local", email: null, userId: null } as const;
    Object.assign(store, { profiles: [profileEntry(local)], profile: local });

    expect((await unlockWith(keys)).unlocked).toBe(true);
    expect(store.profiles.map((p) => p.mode)).toEqual(["local", "linked"]);
    expect(store.removeProfile).not.toHaveBeenCalled();
  });

  it("revokes the session when the profile can't be opened", async () => {
    const keys = account();
    store.openAccountProfile.mockRejectedValueOnce(new Error("disk full"));
    await secretsStore.unlockSession("live-session", genKey(), genKey());

    const { unlocked, error } = await unlockWith(keys);
    expect(unlocked).toBe(false);
    expect(error).toBe("failed");
    expect(keys.accountKey.every((b) => b === 0)).toBe(true);
    expect(trpcClient.login.logout.mutate).toHaveBeenCalledTimes(1);
    expect(secretsStore.hasServerSession).toBe(false);
  });

  it("stores nothing when the server's personal vault doesn't open with the password's account key", async () => {
    const keys = account();
    Object.assign(store, { profiles: [], profile: null });

    expect((await unlockWith({ ...keys, wraps: keyring().wraps })).unlocked).toBe(false);
    expect(store.profiles).toEqual([]);
    expect(secretsStore.isVaultUnlocked).toBe(false);
  });

  it("stays locked when the keypair's public key isn't the one its private key proves", async () => {
    const keys = account();
    const swapped = { ...keys.userKeyPair, publicKey: createUserKeyPair(genKey()).publicKey };

    expect((await unlockWith({ ...keys, userKeyPair: swapped })).unlocked).toBe(false);
    expect(secretsStore.isVaultUnlocked).toBe(false);
    expect(secretsStore.userPublicKey).toBeUndefined();
  });

  it("offline: unlocks with the keypair cached on the device, without the server", async () => {
    const keys = account();
    store.accountKeyMaterial = { ...keys.passwordWrap, userKeyPair: keys.userKeyPair };
    store.vault.getVaults.mockResolvedValue(keys.wraps);
    const offline = { ...session, networkOffline: true };

    const { result } = renderHook(() => useUnlock(), {
      wrapper: ({ children }) => (
        <SessionContext.Provider value={offline}>{children}</SessionContext.Provider>
      ),
    });
    let unlocked: boolean | undefined;
    await act(async () => {
      unlocked = await result.current.unlockByEmail("Alice@example.com", "pw");
    });

    expect(unlocked).toBe(true);
    expect(vi.mocked(session.unlockVault).mock.calls[0]?.[0]).toBe("linked");
    expect(secretsStore.userPublicKey).toBe(keys.userKeyPair.publicKey);
    expect(loginUserCore).not.toHaveBeenCalled();
    // Nothing changed, so nothing is rewritten.
    expect(store.saveAccount).not.toHaveBeenCalled();
  });

  it("keeps no OPAQUE password after an online unlock, even when enrollment comes next", async () => {
    store.needsBiometricEnroll = true;
    const { unlocked } = await unlockWith(account());

    expect(unlocked).toBe(true);
    expect(secretsStore.hasOpaquePassword).toBe(false);
  });

  it("offline: can't add an account the device has no profile for", async () => {
    const offline = { ...session, networkOffline: true };
    const { result } = renderHook(() => useUnlock(), {
      wrapper: ({ children }) => (
        <SessionContext.Provider value={offline}>{children}</SessionContext.Provider>
      ),
    });
    let unlocked: boolean | undefined;
    await act(async () => {
      unlocked = await result.current.unlockByEmail("bob@example.com", "pw");
    });

    expect(unlocked).toBe(false);
    expect(result.current.unlockError).toBe("wrong_account");
    expect(store.selectProfile).not.toHaveBeenCalled();
    expect(derive).not.toHaveBeenCalled();
  });

  describe("secret key (ADR 0008 D4, rule 1)", () => {
    it.each([
      ["is missing", () => store.loadSecretKey.mockResolvedValueOnce(null)],
      ["can't be read", () => store.loadSecretKey.mockRejectedValueOnce(new Error("keychain"))],
    ])("unlocks offline when the stored key %s", async (_, fail) => {
      session.networkOffline = true;
      const keys = account();
      store.accountKeyMaterial = { ...keys.passwordWrap, userKeyPair: keys.userKeyPair };
      store.vault.getVaults.mockResolvedValue(keys.wraps);
      fail();
      const { result } = renderHook(() => useUnlock(), { wrapper });
      await act(async () => {
        expect(await result.current.unlockLocal("pw")).toBe(true);
      });
      expect(store.loadSecretKey).toHaveBeenCalled();
      expect(secretsStore.isVaultUnlocked).toBe(true);
      session.networkOffline = false;
    });

    afterEach(() => store.secretKeys.clear());

    it("stores the key a checked login used", async () => {
      const secretKey = generateSecretKey();
      const { result } = renderHook(() => useUnlock(), { wrapper });
      const keys = account();
      await act(async () => {
        await result.current.unlock(
          {
            email: ALICE.email,
            userId: ALICE.userId,
            password: "pw",
            accountKey: keys.accountKey,
            recoveryKeys: recoveryWrap,
            vaultKeys: keys.wraps,
            userKeyPair: keys.userKeyPair,
          },
          secretKey,
        );
      });

      expect(store.secretKeys.get(ALICE.profileId)).toEqual(secretKey);
    });

    it.each([
      ["a login without a key deletes the stored one", null, false],
      ["the stored key changes nothing", "stored", true],
      ["no key named leaves it", undefined, true],
    ] as const)("%s", async (_, used, kept) => {
      const stored = generateSecretKey();
      store.secretKeys.set(ALICE.profileId, stored.slice());
      const { result } = renderHook(() => useUnlock(), { wrapper });
      const keys = account();
      await act(async () => {
        await result.current.unlock(
          {
            email: ALICE.email,
            userId: ALICE.userId,
            password: "pw",
            accountKey: keys.accountKey,
            recoveryKeys: recoveryWrap,
            vaultKeys: keys.wraps,
            userKeyPair: keys.userKeyPair,
          },
          used === "stored" ? stored.slice() : used,
        );
      });

      expect(store.secretKeys.get(ALICE.profileId)).toEqual(kept ? stored : undefined);
      if (used !== null) expect(store.saveSecretKey).not.toHaveBeenCalled();
    });

    it("a refused login changes neither", async () => {
      const stored = generateSecretKey();
      store.secretKeys.set(ALICE.profileId, stored.slice());
      vi.mocked(loginUserCore).mockRejectedValue(new OpaqueLoginFailedError());
      store.accountKeyMaterial = { ...account().passwordWrap, userKeyPair: keyring().userKeyPair };
      derive.mockImplementation(async () => genKey());
      const { result } = renderHook(() => useUnlock(), { wrapper });

      await act(async () => {
        await result.current.unlockByEmail(ALICE.email, "pw", undefined, generateSecretKey());
      });

      expect(loginUserCore).toHaveBeenCalled();
      expect(store.saveSecretKey).not.toHaveBeenCalled();
      expect(store.secretKeys.get(ALICE.profileId)).toEqual(stored);
    });

    it("hands the typed key to the server login when the device's wrap doesn't open", async () => {
      const secretKey = generateSecretKey();
      let seen: Uint8Array | undefined;
      vi.mocked(loginUserCore).mockImplementationOnce(async (...args) => {
        seen = args[5]?.slice();
        throw new OpaqueLoginFailedError();
      });
      store.accountKeyMaterial = { ...account().passwordWrap, userKeyPair: keyring().userKeyPair };
      derive.mockImplementation(async () => genKey());
      const { result } = renderHook(() => useUnlock(), { wrapper });

      await act(async () => {
        await result.current.unlockByEmail(ALICE.email, "pw", undefined, secretKey);
      });

      expect(seen).toEqual(secretKey);
    });

    it("keeps a key typed on a known device with the OPAQUE password, for the reconnect", async () => {
      const keys = account();
      store.accountKeyMaterial = { ...keys.passwordWrap, userKeyPair: keys.userKeyPair };
      store.vault.getVaults.mockResolvedValue(keys.wraps);
      const secretKey = generateSecretKey();
      const offline = { ...session, networkOffline: true };
      const { result } = renderHook(() => useUnlock(), {
        wrapper: ({ children }) => (
          <SessionContext.Provider value={offline}>{children}</SessionContext.Provider>
        ),
      });

      await act(async () => {
        expect(await result.current.unlockByEmail(ALICE.email, "pw", undefined, secretKey)).toBe(
          true,
        );
      });

      const kept = secretsStore.copyOpaquePassword()!;
      expect(kept).toEqual(await deriveOpaquePassword("pw", ALICE.email, secretKey));
      expect(secretsStore.keptSecretKey(kept)).toEqual(secretKey);
      // Nothing proved it yet: the login that does stores it.
      expect(store.saveSecretKey).not.toHaveBeenCalled();
    });

    it("with a reset pending, keeps the OPAQUE password derived with its sealed key", async () => {
      const keys = account();
      store.accountKeyMaterial = { ...keys.passwordWrap, userKeyPair: keys.userKeyPair };
      store.vault.getVaults.mockResolvedValue(keys.wraps);
      store.secretKeys.set(ALICE.profileId, generateSecretKey());
      const sealedKey = generateSecretKey();
      const pending: PendingRecovery = {
        recoveryAuthKey: B64_32,
        recoveryKeys: {
          recoveryKekSalt: B64_32,
          recoveryVerifier: B64_32,
          encryptedAccountKeyRecovery: toBase64(new Uint8Array(48)),
          accountKeyEncryptionNonceRecovery: toBase64(new Uint8Array(24)),
        },
        secretKey: toBase64(sealedKey),
      };
      store.pendingRecovery = true;
      store.vault.getPendingRecovery.mockResolvedValue(
        sealPendingRecovery(keys.accountKey, fromString(JSON.stringify(pending))),
      );
      const offline = { ...session, networkOffline: true };
      const { result } = renderHook(() => useUnlock(), {
        wrapper: ({ children }) => (
          <SessionContext.Provider value={offline}>{children}</SessionContext.Provider>
        ),
      });

      await act(async () => {
        expect(
          await result.current.unlockByEmail(ALICE.email, "pw", undefined, generateSecretKey()),
        ).toBe(true);
      });

      const kept = secretsStore.copyOpaquePassword()!;
      expect(kept).toEqual(await deriveOpaquePassword("pw", ALICE.email, sealedKey));
      expect(secretsStore.keptSecretKey(kept)).toEqual(sealedKey);
    });

    it("with a reset pending, keeps no OPAQUE password when the vault locks meanwhile", async () => {
      const keys = account();
      store.accountKeyMaterial = { ...keys.passwordWrap, userKeyPair: keys.userKeyPair };
      store.vault.getVaults.mockResolvedValue(keys.wraps);
      const pending: PendingRecovery = {
        recoveryAuthKey: B64_32,
        recoveryKeys: {
          recoveryKekSalt: B64_32,
          recoveryVerifier: B64_32,
          encryptedAccountKeyRecovery: toBase64(new Uint8Array(48)),
          accountKeyEncryptionNonceRecovery: toBase64(new Uint8Array(24)),
        },
        secretKey: toBase64(generateSecretKey()),
      };
      const sealed = sealPendingRecovery(keys.accountKey, fromString(JSON.stringify(pending)));
      store.pendingRecovery = true;
      store.vault.getPendingRecovery.mockImplementation(async () => {
        secretsStore.lock();
        return sealed;
      });
      const offline = { ...session, networkOffline: true };
      const { result } = renderHook(() => useUnlock(), {
        wrapper: ({ children }) => (
          <SessionContext.Provider value={offline}>{children}</SessionContext.Provider>
        ),
      });

      await act(async () => {
        await result.current.unlockByEmail(ALICE.email, "pw", undefined, generateSecretKey());
      });

      expect(secretsStore.copyOpaquePassword()).toBeUndefined();
    });

    it("derives the kept OPAQUE password with the stored key when none is typed", async () => {
      const keys = account();
      store.accountKeyMaterial = { ...keys.passwordWrap, userKeyPair: keys.userKeyPair };
      store.vault.getVaults.mockResolvedValue(keys.wraps);
      const stored = generateSecretKey();
      store.secretKeys.set(ALICE.profileId, stored.slice());
      const offline = { ...session, networkOffline: true };
      const { result } = renderHook(() => useUnlock(), {
        wrapper: ({ children }) => (
          <SessionContext.Provider value={offline}>{children}</SessionContext.Provider>
        ),
      });

      await act(async () => {
        expect(await result.current.unlockByEmail(ALICE.email, "pw")).toBe(true);
      });

      const kept = secretsStore.copyOpaquePassword()!;
      expect(kept).toEqual(await deriveOpaquePassword("pw", ALICE.email, stored));
      expect(secretsStore.keptSecretKey(kept)).toEqual(stored);
    });
  });

  it("online: leaves an account new to this device to the server login", async () => {
    const { result } = renderHook(() => useUnlock(), { wrapper });
    let unlocked: boolean | undefined = false;
    await act(async () => {
      unlocked = await result.current.unlockByEmail("bob@example.com", "pw");
    });

    expect(unlocked).toBeUndefined();
    expect(result.current.unlockError).toBeUndefined();
  });
});
