import { SessionContext, useCreateLocalVault } from "@repo/client";
import { StoredVaultNotOpenedError } from "@repo/client/src/providers/StoreProvider";
import { getPasswordKekParams, setPasswordKekParams } from "@repo/crypto";
import { secretsStore } from "@repo/store";
import { act, renderHook } from "@testing-library/react";
import type { ContextType, ReactNode } from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeStore, profileEntry } from "@/test/fake-store";

// Real hook and keyring generation; the store and the session are replaced.
const store = createFakeStore();
vi.mock("@repo/client/src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store,
}));
// Keeps a reference to the generated account key, to check it gets wiped.
const generated: { accountKey?: Uint8Array } = {};
vi.mock("@repo/client/src/account/create-local-vault", async (importActual) => {
  const actual = await importActual<typeof import("@repo/client/src/account/create-local-vault")>();
  return {
    generateLocalVault: async (password: string) => {
      const created = await actual.generateLocalVault(password);
      generated.accountKey = created.accountKey;
      return created;
    },
  };
});
vi.mock("@repo/crypto/services/decrypt-worker-service", () => ({
  decryptWorkerService: { init: vi.fn() },
}));

const unlockWithAccountKey = vi.fn();
const session = {
  vaultUnlocked: false,
  networkOffline: false,
  unlockWithAccountKey,
} as unknown as ContextType<typeof SessionContext>;

function renderCreate() {
  return renderHook(() => useCreateLocalVault(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <SessionContext.Provider value={session}>{children}</SessionContext.Provider>
    ),
  });
}

const previous = getPasswordKekParams();
beforeAll(() => setPasswordKekParams({ t: 1, m: 8, p: 1 }));
afterAll(() => setPasswordKekParams(previous));

beforeEach(() => {
  Object.assign(store, { profiles: [], profile: null, accountKeyMaterial: null });
  store.needsBiometricEnroll = false;
  // Like the real store: the new profile becomes the active one.
  store.createLocalVault.mockImplementation(async (_material, _recovery, _vaults, profile) => {
    store.profiles = [...store.profiles, profileEntry(profile)];
    store.profile = profile;
  });
  vi.spyOn(secretsStore, "exportVaultKeysForWorker").mockReturnValue(new Map());
});

describe("useCreateLocalVault", () => {
  it("writes nothing until finished, then stores a local keyring and unlocks it as `local`", async () => {
    const { result } = renderCreate();

    let recoveryKey: Uint8Array | undefined;
    await act(async () => {
      recoveryKey = await result.current.createLocalVault("hunter2hunter2");
    });

    expect(recoveryKey).toHaveLength(32);
    // The key is shown now: a crash here must leave no vault behind.
    expect(store.createLocalVault).not.toHaveBeenCalled();
    expect(unlockWithAccountKey).not.toHaveBeenCalled();

    await act(async () => {
      expect(await result.current.finishLocalVault()).toBe("opened");
    });
    expect(store.createLocalVault).toHaveBeenCalledTimes(1);
    const [material, recovery, vaults, profile, name] = store.createLocalVault.mock.calls[0]!;
    expect(profile).toMatchObject({ mode: "local", email: null, userId: null });
    expect(name).toBeUndefined();
    expect(vaults).toHaveLength(1);
    expect(recovery.recoveryVerifier).toBeTypeOf("string");
    expect(unlockWithAccountKey).toHaveBeenCalledWith(
      "local",
      expect.any(Uint8Array),
      vaults,
      material.userKeyPair,
    );
    // Only once: a second finish has nothing left.
    await act(async () => {
      expect(await result.current.finishLocalVault()).toBe("unsaved");
    });
    expect(store.createLocalVault).toHaveBeenCalledTimes(1);
  });

  it("keeps no password for the biometric enrollment that may follow", async () => {
    store.needsBiometricEnroll = true;
    const { result } = renderCreate();

    await act(async () => {
      await result.current.createLocalVault("hunter2hunter2");
      await result.current.finishLocalVault();
    });

    expect(secretsStore.hasOpaquePassword).toBe(false);
  });

  it("reports a created vault that doesn't open as `unlock_failed`, wiping the key", async () => {
    unlockWithAccountKey.mockImplementationOnce(() => {
      throw new Error("keyring doesn't open");
    });
    const { result } = renderCreate();
    await act(async () => {
      await result.current.createLocalVault("hunter2hunter2");
    });

    await act(async () => {
      expect(await result.current.finishLocalVault()).toBe("unopened");
    });

    expect(result.current.createError).toBe("unlock_failed");
    expect(generated.accountKey?.every((byte) => byte === 0)).toBe(true);
  });

  it("adds the vault next to the profiles already on the device, with its name", async () => {
    const linked = {
      profileId: "p-alice",
      mode: "linked",
      email: "alice@example.com",
      userId: "u-alice",
    } as const;
    Object.assign(store, { profiles: [profileEntry(linked)], profile: linked });
    const { result } = renderCreate();

    await act(async () => {
      expect(await result.current.createLocalVault("hunter2hunter2", "Travel")).toHaveLength(32);
      await result.current.finishLocalVault();
    });

    expect(store.createLocalVault.mock.calls[0]?.[4]).toBe("Travel");
    expect(store.profiles).toHaveLength(2);
    expect(result.current.createError).toBeUndefined();
  });

  it("reports a failed write, holding no key", async () => {
    store.createLocalVault.mockRejectedValue(new Error("disk full"));
    const { result } = renderCreate();
    await act(async () => {
      await result.current.createLocalVault("hunter2hunter2");
    });

    await act(async () => {
      expect(await result.current.finishLocalVault()).toBe("unsaved");
    });

    expect(result.current.createError).toBe("save_failed");
    expect(unlockWithAccountKey).not.toHaveBeenCalled();
    expect(generated.accountKey?.every((byte) => byte === 0)).toBe(true);
  });

  it("reports a stored vault that doesn't open as `unlock_failed`: its recovery key stays", async () => {
    store.createLocalVault.mockRejectedValue(new StoredVaultNotOpenedError(new Error("read")));
    const { result } = renderCreate();
    await act(async () => {
      await result.current.createLocalVault("hunter2hunter2");
    });

    await act(async () => {
      expect(await result.current.finishLocalVault()).toBe("unopened");
    });

    expect(result.current.createError).toBe("unlock_failed");
    expect(unlockWithAccountKey).not.toHaveBeenCalled();
    expect(generated.accountKey?.every((byte) => byte === 0)).toBe(true);
  });

  it("wipes the account key it held when left before finishing", async () => {
    const { result, unmount } = renderCreate();
    await act(async () => {
      await result.current.createLocalVault("hunter2hunter2");
    });

    expect(generated.accountKey?.some((byte) => byte !== 0)).toBe(true);

    unmount();

    expect(store.createLocalVault).not.toHaveBeenCalled();
    expect(generated.accountKey?.every((byte) => byte === 0)).toBe(true);
  });
});
