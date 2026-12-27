import { SessionContext } from "@repo/client";
import { generateLocalVault } from "@repo/client/src/account/create-local-vault";
import {
  compareSignUpKit,
  isSignUpKitUnused,
  rememberSignUpKit,
} from "@repo/client/src/account/sign-up-kit";
import { useRecovery } from "@repo/client/src/hooks/use-recovery";
import { LoginThrottledError, LoginUnreachableError } from "@repo/client/src/login";
import { RecoveryFailedError, RecoveryUnconfirmedError } from "@repo/client/src/recover";
import { unwrapAccountKeyWithPassword } from "@repo/client/src/util/derive-password-kek";
import {
  deriveOpaquePassword,
  deriveRecoveryAuthKey,
  generateRecoveryKeys,
  generateSecretKey,
  genKey,
  getPasswordKekParams,
  openPendingRecovery,
  setPasswordKekParams,
  unwrapAccountKeyWithRecoveryKey,
} from "@repo/crypto";
import { pendingRecoverySchema, type RecoveryWrapSchema } from "@repo/schema";
import type { LocalProfile } from "@repo/store";
import { toBase64 } from "@repo/util";
import { act, renderHook } from "@testing-library/react";
import type { ContextType, ReactNode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeStore, profileEntry } from "@/test/fake-store";

const { recoverAccount, finishPendingRecovery } = vi.hoisted(() => ({
  recoverAccount: vi.fn(),
  finishPendingRecovery: vi.fn(),
}));
vi.mock("@repo/client/src/recover", async (importActual) => ({
  ...(await importActual<object>()),
  recoverAccount,
  finishPendingRecovery,
}));
vi.mock("@repo/client/src/util/trpc", () => ({
  useTRPC: () => ({}),
  useTRPCClient: () => ({}),
}));

const ALICE: LocalProfile = {
  profileId: "p-alice",
  mode: "linked",
  email: "alice@example.com",
  userId: "u-alice",
};
const BOB: LocalProfile = {
  profileId: "p-bob",
  mode: "linked",
  email: "bob@example.com",
  userId: "u-bob",
};

const store = createFakeStore();
vi.mock("@repo/client/src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store,
}));

const stored = new Map<string, string>();
const preferences = {
  get: (key: string) => stored.get(key) ?? null,
  set: (key: string, value: string) => void stored.set(key, value),
  remove: (key: string) => void stored.delete(key),
};
vi.mock("@repo/client/src/providers/PreferencesProvider", async (importActual) => ({
  ...(await importActual<object>()),
  usePreferences: () => preferences,
}));

const NEW_KEY = new Uint8Array(32).fill(7);

async function recover(email = "Alice@Example.com") {
  const { result } = renderHook(() => useRecovery());
  await act(async () => {
    await result.current.recover(email, "recovery-key", "new password", NEW_KEY);
  });
}

async function newWrap(): Promise<RecoveryWrapSchema> {
  return await generateRecoveryKeys(genKey());
}

/** What a sign-in as Alice that returns `wrap` finds: true when the sign-up's kit isn't the account's. */
const signInFinds = (wrap: RecoveryWrapSchema) => {
  compareSignUpKit(preferences, ALICE.email, wrap);
  return isSignUpKitUnused(preferences, ALICE.email);
};

beforeEach(() => {
  stored.clear();
  recoverAccount.mockReset().mockResolvedValue(undefined);
  // Bob is active: the recovered account's profile needn't be.
  Object.assign(store, { profiles: [profileEntry(BOB), profileEntry(ALICE)], profile: BOB });
});

describe("useRecovery", () => {
  it("removes this device's stale profile of the recovered account", async () => {
    await recover();

    expect(store.removeProfile).toHaveBeenCalledWith(ALICE.profileId);
    expect(store.forgetQuickUnlock).not.toHaveBeenCalled();
  });

  it("keeps the profile when it holds unsynced changes, dropping only the quick unlocks", async () => {
    store.countPendingChanges.mockResolvedValueOnce(3);

    await recover();

    expect(store.countPendingChanges).toHaveBeenCalledWith(ALICE.profileId);
    expect(store.removeProfile).not.toHaveBeenCalled();
    expect(store.forgetQuickUnlock).toHaveBeenCalledWith(ALICE.profileId);
  });

  describe("with the kit of an unconfirmed sign-up remembered", () => {
    /** The next reset sends `wrap`, then ends with `error`, or answered. */
    function resetSends(wrap: RecoveryWrapSchema, error?: Error) {
      recoverAccount.mockImplementationOnce(async (...args: unknown[]) => {
        (args[6] as (wrap: RecoveryWrapSchema) => void)(wrap);
        if (error) throw error;
      });
    }

    it.each([
      ["went through", undefined],
      ["got no answer", new RecoveryUnconfirmedError()],
    ])("a sign-in after a reset that %s knows the reset's kit", async (_, error) => {
      rememberSignUpKit(preferences, ALICE.email, [await newWrap()]);
      const wrap = await newWrap();
      resetSends(wrap, error);
      await recover();

      expect(signInFinds(wrap)).toBe(false);
      expect(stored.size).toBe(0);
    });

    it("a sign-in after a reset the server never took still calls out the kit", async () => {
      rememberSignUpKit(preferences, ALICE.email, [await newWrap()]);
      resetSends(await newWrap(), new RecoveryUnconfirmedError());
      await recover();

      expect(signInFinds(await newWrap())).toBe(true);
    });

    it("keeps a notice that wasn't read yet", async () => {
      rememberSignUpKit(preferences, ALICE.email, [await newWrap()]);
      expect(signInFinds(await newWrap())).toBe(true);
      const wrap = await newWrap();
      resetSends(wrap);
      await recover();

      expect(isSignUpKitUnused(preferences, ALICE.email)).toBe(true);
      expect(signInFinds(wrap)).toBe(true);
    });
  });

  it("remembers nothing of a reset without an unconfirmed sign-up", async () => {
    const wrap = await newWrap();
    recoverAccount.mockImplementationOnce(async (...args: unknown[]) => {
      (args[6] as (wrap: RecoveryWrapSchema) => void)(wrap);
    });
    await recover();

    expect(stored.size).toBe(0);
  });

  it("leaves other accounts' profiles alone", async () => {
    await recover("carol@example.com");

    expect(store.removeProfile).not.toHaveBeenCalled();
    expect(store.forgetQuickUnlock).not.toHaveBeenCalled();
  });

  describe("secret key (ADR 0008 D7)", () => {
    afterEach(() => store.secretKeys.clear());

    /** The secret key `recoverAccount` derived the new OPAQUE password with, copied. */
    async function recoverWith(email: string, secretKey?: Uint8Array | null) {
      let seen: Uint8Array | undefined | "not called" = "not called";
      recoverAccount.mockImplementationOnce(async (...args: unknown[]) => {
        seen = (args[5] as Uint8Array | undefined)?.slice();
      });
      const { result } = renderHook(() => useRecovery());
      await act(async () => {
        await result.current.recover(email, "recovery-key", "new password", NEW_KEY, secretKey);
      });
      return seen;
    }

    it("keeps the key this device stores for the account when none is chosen", async () => {
      const stored = generateSecretKey();
      store.secretKeys.set(ALICE.profileId, stored.slice());

      expect(await recoverWith("alice@example.com")).toEqual(stored);
    });

    it("uses the chosen key, or none", async () => {
      store.secretKeys.set(ALICE.profileId, generateSecretKey());
      const chosen = generateSecretKey();

      expect(await recoverWith("alice@example.com", chosen)).toEqual(chosen);
      expect(await recoverWith("alice@example.com", null)).toBeUndefined();
      expect(await recoverWith("carol@example.com", chosen)).toEqual(chosen);
      expect(await recoverWith("carol@example.com")).toBeUndefined();
    });
  });
});

describe("useRecovery — checking the key first", () => {
  async function check(recoveryKey: string) {
    const { result } = renderHook(() => useRecovery());
    let ok = false;
    await act(async () => {
      ok = await result.current.checkRecoveryKey(recoveryKey, "alice@example.com");
    });
    return { ok, error: result.current.recoveryError };
  }

  it("accepts a well-formed account key without asking the server", async () => {
    expect(await check(toBase64(new Uint8Array(32).fill(7)))).toEqual({
      ok: true,
      error: undefined,
    });
    expect(recoverAccount).not.toHaveBeenCalled();
  });

  it("refuses a malformed one", async () => {
    expect(await check("not a key")).toEqual({ ok: false, error: "invalid_key" });
  });
});

describe("useRecovery — a finish without an answer", () => {
  it("doesn't say the old key holds, not even when the retry is then refused", async () => {
    recoverAccount
      .mockRejectedValueOnce(new RecoveryUnconfirmedError())
      .mockRejectedValueOnce(new RecoveryFailedError());
    const { result } = renderHook(() => useRecovery());
    const attempt = () =>
      act(async () => {
        await result.current.recover(ALICE.email, "recovery-key", "new password", NEW_KEY);
      });

    await attempt();
    expect(result.current.recoveryError).toBe("unconfirmed");
    expect(result.current.recoveryErrorMessage).toMatch(/couldn't tell whether/i);
    expect(store.removeProfile).not.toHaveBeenCalled();

    await attempt();
    expect(result.current.recoveryError).toBe("unconfirmed");
  });

  it("knows the account again when the retry spells its email differently", async () => {
    recoverAccount
      .mockRejectedValueOnce(new RecoveryUnconfirmedError())
      .mockRejectedValueOnce(new RecoveryFailedError());
    const { result } = renderHook(() => useRecovery());
    const attempt = (email: string) =>
      act(async () => {
        await result.current.recover(email, "recovery-key", "new password", NEW_KEY);
      });

    await attempt(ALICE.email);
    await attempt("Alice@Example.com");

    expect(result.current.recoveryError).toBe("unconfirmed");
    expect(result.current.recoveryErrorMessage).not.toMatch(/old one still holds/i);
  });

  it("keeps the saved keys held for that account, a later throttle too", async () => {
    recoverAccount
      .mockRejectedValueOnce(new RecoveryUnconfirmedError())
      .mockRejectedValueOnce(new LoginThrottledError());
    const { result } = renderHook(() => useRecovery());
    const attempt = () =>
      act(async () => {
        await result.current.recover(ALICE.email, "recovery-key", "new password", NEW_KEY);
      });

    expect(result.current.savedKeysMayHold(ALICE.email)).toBe(false);
    await attempt();
    await attempt();
    act(() => result.current.clearRecoveryError());

    expect(result.current.savedKeysMayHold("Alice@Example.com")).toBe(true);
    expect(result.current.savedKeysMayHold(BOB.email)).toBe(false);
  });

  it("lets the keys go once a later reset goes through", async () => {
    recoverAccount
      .mockRejectedValueOnce(new RecoveryUnconfirmedError())
      .mockResolvedValueOnce(undefined);
    const { result } = renderHook(() => useRecovery());
    const attempt = () =>
      act(async () => {
        await result.current.recover(ALICE.email, "recovery-key", "new password", NEW_KEY);
      });

    await attempt();
    await attempt();

    expect(result.current.savedKeysMayHold(ALICE.email)).toBe(false);
  });

  it("says the old key holds when another email's reset is refused", async () => {
    recoverAccount
      .mockRejectedValueOnce(new RecoveryUnconfirmedError())
      .mockRejectedValueOnce(new RecoveryFailedError());
    const { result } = renderHook(() => useRecovery());
    const attempt = (email: string) =>
      act(async () => {
        await result.current.recover(email, "recovery-key", "new password", NEW_KEY);
      });

    await attempt(ALICE.email);
    await attempt("carol@example.com");

    expect(result.current.recoveryError).toBe("failed");
    expect(result.current.recoveryErrorMessage).toMatch(/your old one still holds/i);
  });

  it("sends the saved key although the caller wipes its buffer mid-reset", async () => {
    let sent: Uint8Array | undefined;
    recoverAccount.mockImplementationOnce(async (...args: unknown[]) => {
      sent = (args[4] as Uint8Array).slice();
    });
    const { result } = renderHook(() => useRecovery());
    const key = NEW_KEY.slice();

    await act(async () => {
      const done = result.current.recover(ALICE.email, "recovery-key", "new password", key);
      key.fill(0);
      await done;
    });

    expect(sent).toEqual(NEW_KEY);
  });

  it("says a refused reset leaves the old key holding", async () => {
    recoverAccount.mockRejectedValueOnce(new RecoveryFailedError());
    const { result } = renderHook(() => useRecovery());

    await act(async () => {
      await result.current.recover(ALICE.email, "recovery-key", "new password", NEW_KEY);
    });

    expect(result.current.recoveryErrorMessage).toMatch(/your old one still holds/i);
  });
});

describe("useRecovery — offline", () => {
  it("refuses an account's recovery while the device is offline", async () => {
    const session = { networkOffline: true } as ContextType<typeof SessionContext>;
    const { result } = renderHook(() => useRecovery(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <SessionContext.Provider value={session}>{children}</SessionContext.Provider>
      ),
    });

    await act(async () => {
      expect(
        await result.current.recover(ALICE.email, "recovery-key", "new password", NEW_KEY),
      ).toBe(false);
    });

    expect(result.current.recoveryError).toBe("offline");
    expect(recoverAccount).not.toHaveBeenCalled();
    expect(store.removeProfile).not.toHaveBeenCalled();
  });
});

describe("useRecovery — local vault", () => {
  const PASSWORD = "hunter2hunter2";
  const NEW_PASSWORD = "a brand new password";

  const previous = getPasswordKekParams();
  beforeAll(() => setPasswordKekParams({ t: 1, m: 8, p: 1 }));
  afterAll(() => setPasswordKekParams(previous));

  let local: Awaited<ReturnType<typeof generateLocalVault>>;

  beforeEach(async () => {
    local = await generateLocalVault(PASSWORD);
    Object.assign(store, {
      profiles: [profileEntry(local.profile)],
      profile: local.profile,
      accountKeyMaterial: local.material,
    });
    store.vault.getRecoveryKeyMaterial.mockResolvedValue(local.recovery);
    store.vault.getVaults.mockResolvedValue(local.vaults);
  });

  async function recoverLocal(recoveryKey: string) {
    const { result } = renderHook(() => useRecovery());
    let done = false;
    await act(async () => {
      done = await result.current.recoverLocal(recoveryKey, NEW_PASSWORD, NEW_KEY);
    });
    return { done, error: result.current.recoveryError };
  }

  it("rewraps the same account key under the new password and a new recovery key", async () => {
    const { done, error } = await recoverLocal(toBase64(local.recoveryKey));

    expect(error).toBeUndefined();
    expect(done).toBe(true);
    const [profileId, material, recovery] = store.saveLocalKeyMaterial.mock.calls[0]!;
    expect(profileId).toBe(local.profile.profileId);
    // Same account key: the vault keys (and every record) still open.
    expect(await unwrapAccountKeyWithPassword(NEW_PASSWORD, material)).toEqual(local.accountKey);
    await expect(unwrapAccountKeyWithPassword(PASSWORD, material)).rejects.toThrow();
    expect(material.userKeyPair).toEqual(local.material.userKeyPair);
    // The new recovery key opens the new wrap; the old one doesn't.
    expect(await unwrapAccountKeyWithRecoveryKey(NEW_KEY, recovery)).toEqual(local.accountKey);
    await expect(unwrapAccountKeyWithRecoveryKey(local.recoveryKey, recovery)).rejects.toThrow();
    expect(recovery.recoveryVerifier).not.toBe(local.recovery.recoveryVerifier);
    // Nothing opens it without the new password any more.
    expect(store.forgetQuickUnlock).toHaveBeenCalledWith(local.profile.profileId);
    expect(recoverAccount).not.toHaveBeenCalled();
  });

  it("stores a wrap for the saved key although the caller wipes its buffer mid-reset", async () => {
    const { result } = renderHook(() => useRecovery());
    const key = NEW_KEY.slice();

    await act(async () => {
      const done = result.current.recoverLocal(toBase64(local.recoveryKey), NEW_PASSWORD, key);
      key.fill(0);
      await done;
    });

    const recovery = store.saveLocalKeyMaterial.mock.calls.at(-1)![2];
    expect(await unwrapAccountKeyWithRecoveryKey(NEW_KEY, recovery)).toEqual(local.accountKey);
  });

  it("works offline: no server involved", async () => {
    const session = { networkOffline: true } as ContextType<typeof SessionContext>;
    const { result } = renderHook(() => useRecovery(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <SessionContext.Provider value={session}>{children}</SessionContext.Provider>
      ),
    });

    await act(async () => {
      expect(
        await result.current.recoverLocal(toBase64(local.recoveryKey), NEW_PASSWORD, NEW_KEY),
      ).toBe(true);
    });
    expect(store.saveLocalKeyMaterial).toHaveBeenCalled();
  });

  it("refuses a recovery key that doesn't open this vault", async () => {
    const other = await generateLocalVault(PASSWORD);

    const { done, error } = await recoverLocal(toBase64(other.recoveryKey));

    expect(done).toBe(false);
    expect(error).toBe("wrong_key");
    expect(store.saveLocalKeyMaterial).not.toHaveBeenCalled();
    expect(store.forgetQuickUnlock).not.toHaveBeenCalled();
  });

  it("never overwrites the wraps with a key that doesn't open the vault", async () => {
    // A recovery wrap of another keyring: it opens, but to the wrong account key.
    const other = await generateLocalVault(PASSWORD);
    store.vault.getRecoveryKeyMaterial.mockResolvedValue(other.recovery);

    const { done, error } = await recoverLocal(toBase64(other.recoveryKey));

    expect(done).toBe(false);
    expect(error).toBe("failed");
    expect(store.saveLocalKeyMaterial).not.toHaveBeenCalled();
    expect(store.forgetQuickUnlock).not.toHaveBeenCalled();
  });

  it("refuses a malformed recovery key", async () => {
    const { error } = await recoverLocal("not a key");

    expect(error).toBe("invalid_key");
    expect(store.saveLocalKeyMaterial).not.toHaveBeenCalled();
  });

  async function checkLocal(recoveryKey: string) {
    const { result } = renderHook(() => useRecovery());
    let ok = false;
    await act(async () => {
      ok = await result.current.checkRecoveryKey(recoveryKey);
    });
    return { ok, error: result.current.recoveryError };
  }

  it("checks the recovery key against the vault before the new password", async () => {
    expect(await checkLocal(toBase64(local.recoveryKey))).toEqual({ ok: true, error: undefined });

    const other = await generateLocalVault(PASSWORD);
    expect(await checkLocal(toBase64(other.recoveryKey))).toEqual({
      ok: false,
      error: "wrong_key",
    });
    expect(await checkLocal("not a key")).toEqual({ ok: false, error: "invalid_key" });
    expect(store.saveLocalKeyMaterial).not.toHaveBeenCalled();
  });

  it("only recovers a local profile", async () => {
    Object.assign(store, { profile: ALICE });

    const { error } = await recoverLocal(toBase64(local.recoveryKey));

    expect(error).toBe("failed");
    expect(store.saveLocalKeyMaterial).not.toHaveBeenCalled();
  });
});

describe("useRecovery — account vault on this device", () => {
  const PASSWORD = "hunter2hunter2";
  const NEW_PASSWORD = "a brand new password";

  const previous = getPasswordKekParams();
  beforeAll(() => setPasswordKekParams({ t: 1, m: 8, p: 1 }));
  afterAll(() => setPasswordKekParams(previous));

  let keyring: Awaited<ReturnType<typeof generateLocalVault>>;

  beforeEach(async () => {
    keyring = await generateLocalVault(PASSWORD);
    Object.assign(store, {
      profiles: [profileEntry(BOB), profileEntry(ALICE)],
      profile: BOB,
      accountKeyMaterial: keyring.material,
      pendingRecovery: false,
    });
    const { recoveryVerifier: _, ...wrap } = keyring.recovery;
    store.vault.getRecoveryWrap.mockResolvedValue(wrap);
    store.vault.getVaults.mockResolvedValue(keyring.vaults);
    store.vault.getPendingRecovery.mockResolvedValue(null);
  });

  function render(networkOffline: boolean) {
    const session = { networkOffline } as ContextType<typeof SessionContext>;
    return renderHook(() => useRecovery(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <SessionContext.Provider value={session}>{children}</SessionContext.Provider>
      ),
    }).result;
  }

  async function recoverWith(
    recoveryKey: Uint8Array,
    networkOffline = true,
    secretKey?: Uint8Array | null,
  ) {
    const result = render(networkOffline);
    let done = false;
    await act(async () => {
      done = await result.current.recover(
        "alice@example.com",
        toBase64(recoveryKey),
        NEW_PASSWORD,
        NEW_KEY,
        secretKey,
      );
    });
    return { done, error: result.current.recoveryError };
  }

  function pendingOf(call: unknown[]) {
    const sealed = call[3] as Parameters<typeof openPendingRecovery>[1];
    const plaintext = openPendingRecovery(keyring.accountKey, sealed);
    return pendingRecoverySchema.parse(JSON.parse(new TextDecoder().decode(plaintext)));
  }

  it("resets offline on the device and keeps the server's part for later", async () => {
    const { done, error } = await recoverWith(keyring.recoveryKey);
    expect(done).toBe(true);

    expect(error).toBeUndefined();
    expect(store.selectProfile).toHaveBeenCalledWith(ALICE.profileId);
    const call = store.saveLinkedRecovery.mock.calls[0]!;
    const [profileId, material, recoveryWrap] = call;
    expect(profileId).toBe(ALICE.profileId);
    expect(await unwrapAccountKeyWithPassword(NEW_PASSWORD, material)).toEqual(keyring.accountKey);
    expect(await unwrapAccountKeyWithRecoveryKey(NEW_KEY, recoveryWrap)).toEqual(
      keyring.accountKey,
    );
    expect(recoveryWrap).not.toHaveProperty("recoveryVerifier");

    // The server's proof is the old key's; the recovery wrap is the one just made. The
    // server's wrap comes when it's sent, the device's stays here.
    const pending = pendingOf(call);
    expect(pending.recoveryAuthKey).toBe(
      toBase64(await deriveRecoveryAuthKey(keyring.recoveryKey)),
    );
    expect(pending.recoveryKeys).toMatchObject(recoveryWrap);
    expect(JSON.stringify(pending)).not.toContain(material.encryptedAccountKey);
    expect(store.forgetQuickUnlock).toHaveBeenCalledWith(ALICE.profileId);
    expect(recoverAccount).not.toHaveBeenCalled();
  });

  it("offline, seals the chosen secret key in the pending reset, not in the store", async () => {
    const chosen = generateSecretKey();

    expect((await recoverWith(keyring.recoveryKey, true, chosen)).done).toBe(true);

    expect(pendingOf(store.saveLinkedRecovery.mock.calls[0]!).secretKey).toBe(toBase64(chosen));
    expect(store.saveSecretKey).not.toHaveBeenCalled();
  });

  it("offline, seals none when no secret key is chosen", async () => {
    store.secretKeys.set(ALICE.profileId, generateSecretKey());
    try {
      expect((await recoverWith(keyring.recoveryKey, true, null)).done).toBe(true);
    } finally {
      store.secretKeys.clear();
    }

    expect(pendingOf(store.saveLinkedRecovery.mock.calls[0]!).secretKey).toBeNull();
  });

  it("online, derives the reset's OPAQUE password with the chosen secret key", async () => {
    const chosen = generateSecretKey();
    let sent: Uint8Array | undefined;
    finishPendingRecovery.mockImplementationOnce(async (...args: unknown[]) => {
      sent = (args[2] as Uint8Array).slice();
    });

    expect((await recoverWith(keyring.recoveryKey, false, chosen)).done).toBe(true);

    expect(sent).toEqual(await deriveOpaquePassword(NEW_PASSWORD, "alice@example.com", chosen));
  });

  it("online, hands the reset to the server right away and keeps nothing pending", async () => {
    finishPendingRecovery.mockResolvedValueOnce(undefined);

    const { done } = await recoverWith(keyring.recoveryKey, false);

    expect(done).toBe(true);
    const call = store.saveLinkedRecovery.mock.calls[0]!;
    expect(finishPendingRecovery).toHaveBeenCalledWith(
      expect.anything(),
      "alice@example.com",
      expect.any(Uint8Array),
      pendingOf(call),
      expect.any(Function),
    );
    expect(store.clearPendingRecovery).toHaveBeenCalledWith(ALICE.profileId);
    expect(recoverAccount).not.toHaveBeenCalled();
    expect(store.removeProfile).not.toHaveBeenCalled();
  });

  it("online, derives the reset's OPAQUE password with the stored secret key", async () => {
    const stored = generateSecretKey();
    store.secretKeys.set(ALICE.profileId, stored.slice());
    let sent: Uint8Array | undefined;
    finishPendingRecovery.mockImplementationOnce(async (...args: unknown[]) => {
      sent = (args[2] as Uint8Array).slice();
    });

    try {
      expect((await recoverWith(keyring.recoveryKey, false)).done).toBe(true);
    } finally {
      store.secretKeys.clear();
    }

    expect(sent).toEqual(await deriveOpaquePassword(NEW_PASSWORD, "alice@example.com", stored));
  });

  it("stores a wrap for the saved key although the caller wipes its buffer mid-reset", async () => {
    const result = render(true);
    const key = NEW_KEY.slice();

    await act(async () => {
      const done = result.current.recover(
        "alice@example.com",
        toBase64(keyring.recoveryKey),
        NEW_PASSWORD,
        key,
      );
      key.fill(0);
      await done;
    });

    const [, , recoveryWrap] = store.saveLinkedRecovery.mock.calls.at(-1)!;
    expect(await unwrapAccountKeyWithRecoveryKey(NEW_KEY, recoveryWrap)).toEqual(
      keyring.accountKey,
    );
  });

  it("says the account took the reset when the device then can't store it", async () => {
    finishPendingRecovery.mockResolvedValueOnce(undefined);
    store.saveLinkedRecovery.mockRejectedValueOnce(new Error("disk full"));

    const { done, error } = await recoverWith(keyring.recoveryKey, false);

    expect(done).toBe(false);
    expect(error).toBe("not_stored");
  });

  it("holds the saved keys once the account took the reset, and a refused retry says so", async () => {
    finishPendingRecovery
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new RecoveryFailedError());
    store.saveLinkedRecovery.mockRejectedValueOnce(new Error("disk full"));
    const result = render(false);
    const attempt = () =>
      act(async () => {
        await result.current.recover(
          "alice@example.com",
          toBase64(keyring.recoveryKey),
          NEW_PASSWORD,
          NEW_KEY,
        );
      });

    await attempt();
    await attempt();

    expect(result.current.recoveryError).toBe("not_stored");
    expect(result.current.recoveryErrorMessage).not.toMatch(/old one still holds/i);
    expect(result.current.savedKeysMayHold("alice@example.com")).toBe(true);
  });

  it("online, changes nothing when the server refuses (a stale cached wrap)", async () => {
    finishPendingRecovery.mockRejectedValueOnce(new RecoveryFailedError());

    const { done, error } = await recoverWith(keyring.recoveryKey, false);

    expect(done).toBe(false);
    expect(error).toBe("failed");
    expect(store.saveLinkedRecovery).not.toHaveBeenCalled();
    expect(store.forgetQuickUnlock).not.toHaveBeenCalled();
  });

  it("a sign-in knows the kit of a reset this device failed to store", async () => {
    rememberSignUpKit(preferences, ALICE.email, [await newWrap()]);
    finishPendingRecovery.mockResolvedValueOnce(undefined);
    store.saveLinkedRecovery.mockRejectedValueOnce(new Error("disk full"));

    const { done, error } = await recoverWith(keyring.recoveryKey, false);

    expect({ done, error }).toEqual({ done: false, error: "not_stored" });
    const pending = finishPendingRecovery.mock.lastCall![3] as {
      recoveryKeys: RecoveryWrapSchema;
    };
    expect(signInFinds(pending.recoveryKeys)).toBe(false);
  });

  it("online but unreachable, keeps the reset pending for the next connect", async () => {
    finishPendingRecovery.mockRejectedValueOnce(new LoginUnreachableError());

    await recoverWith(keyring.recoveryKey, false);

    expect(store.saveLinkedRecovery).toHaveBeenCalled();
    expect(store.clearPendingRecovery).not.toHaveBeenCalled();
  });

  it("keeps an earlier pending reset's proof: the server still knows only that key", async () => {
    await recoverWith(keyring.recoveryKey);
    const firstCall = store.saveLinkedRecovery.mock.calls[0]!;
    store.vault.getRecoveryWrap.mockResolvedValue(firstCall[2]);
    store.vault.getPendingRecovery.mockResolvedValue(firstCall[3]);

    await recoverWith(NEW_KEY);

    const pending = pendingOf(store.saveLinkedRecovery.mock.calls[1]!);
    expect(pending.recoveryAuthKey).toBe(pendingOf(firstCall).recoveryAuthKey);
  });

  it("refuses a key that doesn't open the cached wrap while offline", async () => {
    const other = await generateLocalVault(PASSWORD);

    const { done, error } = await recoverWith(other.recoveryKey);

    expect(done).toBe(false);
    expect(error).toBe("wrong_key");
    expect(store.saveLinkedRecovery).not.toHaveBeenCalled();
  });

  it("leaves a key the cached wrap doesn't open to the server when online", async () => {
    const other = await generateLocalVault(PASSWORD);

    await recoverWith(other.recoveryKey, false);

    expect(store.saveLinkedRecovery).not.toHaveBeenCalled();
    expect(recoverAccount).toHaveBeenCalled();
  });

  it("needs the server for an account without a cached wrap", async () => {
    store.vault.getRecoveryWrap.mockResolvedValue(null);

    const { error } = await recoverWith(keyring.recoveryKey);

    expect(error).toBe("offline");
    expect(store.saveLinkedRecovery).not.toHaveBeenCalled();
  });
});
