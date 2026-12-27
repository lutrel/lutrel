import {
  SessionContext,
  type SessionMode,
  secretKeyChangeMessage,
  useChangeSecretKey,
} from "@repo/client";
import {
  PasswordChangeFailedError,
  PasswordChangeUnconfirmedError,
  WrongPasswordError,
} from "@repo/client/src/account/change-password";
import {
  generateLocalVault,
  type NewLocalVault,
} from "@repo/client/src/account/create-local-vault";
import {
  deriveOpaquePassword,
  generateSecretKey,
  genKey,
  getPasswordKekParams,
  setPasswordKekParams,
} from "@repo/crypto";
import { type LocalProfile, secretsStore } from "@repo/store";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ContextType, ReactNode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeStore, profileEntry } from "@/test/fake-store";

// Real hook and kit; the store, the session and the server are replaced.
vi.mock("@repo/crypto", async (importActual) => {
  const actual = await importActual<typeof import("@repo/crypto")>();
  return {
    ...actual,
    generateSecretKey: vi.fn(actual.generateSecretKey),
    genKey: vi.fn(actual.genKey),
  };
});
const store = createFakeStore();
vi.mock("@repo/client/src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store,
}));
vi.mock("@repo/client/src/util/trpc", () => ({
  useTRPC: () => ({}),
  useTRPCClient: () => ({}),
}));
const changeAccountSecretKey = vi.hoisted(() => vi.fn());
vi.mock("@repo/client/src/account/change-password", async (importActual) => ({
  ...(await importActual<object>()),
  changeAccountSecretKey,
}));
const persistSession = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@repo/client/src/util/persist-session", () => ({ persistSession }));
const connect = vi.hoisted(() =>
  vi.fn(async (_credential: string, _secretKey?: Uint8Array | null) => "online"),
);
vi.mock("@repo/client/src/hooks/use-connect-server", async (importActual) => ({
  ...(await importActual<object>()),
  // Copied as the real one does: the hook wipes its keys once the change is over.
  useConnectServer: () => ({
    connect: (credential: string, secretKey?: Uint8Array | null) =>
      connect(credential, secretKey?.slice() ?? secretKey),
  }),
}));

const PASSWORD = "hunter2hunter2";
const ALICE: LocalProfile = {
  profileId: "p-alice",
  mode: "linked",
  email: "alice@example.com",
  userId: "u-alice",
};
const attachServer = vi.fn(async () => undefined);
const detachServer = vi.fn();

type Seen = {
  currentKey?: Uint8Array | null;
  newKey?: Uint8Array | null;
  recoveryKey?: Uint8Array;
};

function renderChange(mode: SessionMode = "online", networkOffline = false, strict = false) {
  const session = {
    mode,
    networkOffline,
    attachServer,
    detachServer,
  } as unknown as ContextType<typeof SessionContext>;
  return renderHook(() => useChangeSecretKey(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <SessionContext.Provider value={session}>{children}</SessionContext.Provider>
    ),
    reactStrictMode: strict,
  });
}

type Hook = ReturnType<typeof renderChange>["result"];

/** Starts the change, which waits for its kit; saves the kit once shown. */
async function changeWithKit(result: Hook, action: "on" | "rotate") {
  let done: Promise<boolean> | undefined;
  act(() => {
    done = result.current.changeSecretKey(action, PASSWORD);
  });
  await waitFor(() => expect(result.current.kit).not.toBeNull());
  const kit = {
    secretKey: result.current.kit!.secretKey.slice(),
    recoveryKey: result.current.kit!.recoveryKey.slice(),
  };
  // ADR 0008 rule 2: nothing went out before the kit is saved.
  expect(changeAccountSecretKey).not.toHaveBeenCalled();
  let ok = false;
  await act(async () => {
    result.current.onKitSaved();
    ok = await done!;
  });
  return { ok, kit };
}

/** What `changeAccountSecretKey` got, copied when it got it (the hook wipes its keys after). */
function recordChange(seen: Seen, outcome: () => Promise<void> = async () => {}) {
  changeAccountSecretKey.mockImplementationOnce(async (...args: unknown[]) => {
    const change = args[4] as Seen;
    seen.currentKey = change.currentKey?.slice() ?? null;
    seen.newKey = change.newKey?.slice() ?? null;
    seen.recoveryKey = change.recoveryKey?.slice();
    await outcome();
  });
}

const previous = getPasswordKekParams();
beforeAll(() => setPasswordKekParams({ t: 1, m: 8, p: 1 }));
afterAll(() => setPasswordKekParams(previous));

let local: NewLocalVault;

beforeEach(async () => {
  local = await generateLocalVault(PASSWORD);
  store.profiles = [profileEntry(ALICE)];
  store.profile = ALICE;
  store.accountKeyMaterial = local.material;
  store.vault.getVaults.mockResolvedValue(local.vaults);
  secretsStore.unlockWithAccountKey(local.accountKey.slice());
  secretsStore.loadVaultKeys(local.vaults);
  vi.spyOn(secretsStore, "hasServerSession", "get").mockReturnValue(true);
});

afterEach(() => {
  store.secretKeys.clear();
  secretsStore.clearOpaquePassword();
  secretsStore.lock();
});

describe("useChangeSecretKey", () => {
  it("is off without a stored key, on with one", async () => {
    const off = renderChange();
    await waitFor(() => expect(off.result.current.enabled).toBe(false));

    store.secretKeys.set(ALICE.profileId, generateSecretKey());
    const on = renderChange();
    await waitFor(() => expect(on.result.current.enabled).toBe(true));
    expect(on.result.current.available).toBe(true);
  });

  it("isn't there for a local vault", () => {
    store.profile = { profileId: "p-local", mode: "local" } as LocalProfile;
    expect(renderChange("local").result.current.available).toBe(false);
  });

  it.each([
    ["offline", false],
    ["online", true],
  ] as const)("is blocked while %s (network down: %s)", async (mode, networkOffline) => {
    const { result } = renderChange(mode, networkOffline);
    expect(result.current.blocked).toBe(true);

    await act(async () => {
      expect(await result.current.changeSecretKey("on", PASSWORD)).toBe(false);
    });

    expect(result.current.error).toBe("offline");
    expect(result.current.kit).toBeNull();
    expect(changeAccountSecretKey).not.toHaveBeenCalled();
  });

  it("checks the password before it shows a kit", async () => {
    const { result } = renderChange();

    await act(async () => {
      expect(await result.current.changeSecretKey("on", "not my password")).toBe(false);
    });

    expect(result.current.error).toBe("wrong_password");
    expect(result.current.kit).toBeNull();
    expect(changeAccountSecretKey).not.toHaveBeenCalled();
  });

  it("turns it on: the kit is saved first, then the change and the login with the new key", async () => {
    const seen: Seen = {};
    recordChange(seen);
    const { result } = renderChange();

    const { ok, kit } = await changeWithKit(result, "on");

    expect(ok).toBe(true);
    expect(seen).toEqual({ currentKey: null, newKey: kit.secretKey, recoveryKey: kit.recoveryKey });
    expect(changeAccountSecretKey).toHaveBeenCalledWith(
      expect.anything(),
      attachServer,
      ALICE,
      PASSWORD,
      expect.anything(),
      expect.any(Function),
      expect.any(Function),
    );
    // Every session was revoked: dropped from the persisted login before the login with the new key.
    expect(detachServer).toHaveBeenCalled();
    expect(persistSession).toHaveBeenCalledWith(ALICE.profileId);
    expect(store.forgetQuickUnlock).toHaveBeenCalledWith(ALICE.profileId, { keepSession: true });
    expect(connect).toHaveBeenCalledWith(PASSWORD, kit.secretKey);
    expect(persistSession.mock.invocationCallOrder.at(-1)).toBeLessThan(
      connect.mock.invocationCallOrder[0]!,
    );
    // The device's password wrap stays: the password didn't change.
    expect(store.saveAccount).not.toHaveBeenCalled();
    expect(result.current.kit).toBeNull();
  });

  it("rotates it: the fresh login uses the stored key", async () => {
    const stored = generateSecretKey();
    store.secretKeys.set(ALICE.profileId, stored);
    const seen: Seen = {};
    recordChange(seen);
    const { result } = renderChange();

    const { ok, kit } = await changeWithKit(result, "rotate");

    expect(ok).toBe(true);
    expect(seen).toEqual({
      currentKey: stored,
      newKey: kit.secretKey,
      recoveryKey: kit.recoveryKey,
    });
    expect(kit.secretKey).not.toEqual(stored);
    expect(connect).toHaveBeenCalledWith(PASSWORD, kit.secretKey);
  });

  it("turns it off without a kit, keeping the recovery key", async () => {
    const stored = generateSecretKey();
    store.secretKeys.set(ALICE.profileId, stored);
    const seen: Seen = {};
    recordChange(seen);
    const { result } = renderChange();

    await act(async () => {
      expect(await result.current.changeSecretKey("off", PASSWORD)).toBe(true);
    });

    expect(seen).toEqual({ currentKey: stored, newKey: null, recoveryKey: undefined });
    expect(result.current.kit).toBeNull();
    expect(connect).toHaveBeenCalledWith(PASSWORD, null);
  });

  it("keeps the password with the new key for the auto-reconnect when the login fails", async () => {
    recordChange({});
    connect.mockResolvedValueOnce("unreachable");
    const { result } = renderChange();

    const { ok, kit } = await changeWithKit(result, "on");

    expect(ok).toBe(true);
    const kept = await deriveOpaquePassword(PASSWORD, ALICE.email, kit.secretKey);
    expect(secretsStore.copyOpaquePassword()).toEqual(kept);
    expect(secretsStore.keptSecretKey(kept)).toEqual(kit.secretKey);
  });

  it.each([
    ["PasswordChangeFailedError", "failed", new PasswordChangeFailedError()],
    // The password opened the device's wrap: a refused login is a stale key, not the password.
    ["WrongPasswordError", "failed", new WrongPasswordError()],
  ])("reports a refused change (%s) and keeps the session", async (_name, error, e) => {
    recordChange({}, async () => {
      throw e;
    });
    const { result } = renderChange();

    const { ok } = await changeWithKit(result, "rotate");

    expect(ok).toBe(false);
    expect(result.current.error).toBe(error);
    expect(persistSession).toHaveBeenCalledWith(ALICE.profileId);
    expect(detachServer).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect(store.saveSecretKey).not.toHaveBeenCalled();
    expect(result.current.kit).toBeNull();
  });

  it.each([false, true])(
    "settles the change and wipes the kit's keys when it is left unsaved (strict mode: %s)",
    async (strict) => {
      const { result, unmount } = renderChange("online", false, strict);
      await waitFor(() => expect(result.current.enabled).toBe(false));
      store.loadSecretKey.mockClear();
      let done: Promise<boolean> | undefined;
      act(() => {
        done = result.current.changeSecretKey("on", PASSWORD);
      });
      await waitFor(() => expect(result.current.kit).not.toBeNull());
      const { secretKey, recoveryKey: shown } = result.current.kit!;
      const drawn = vi.mocked(genKey).mock.results.at(-1)!.value as Uint8Array;

      unmount();

      expect(await done).toBe(false);
      for (const key of [secretKey, shown, drawn]) {
        expect(key.every((byte) => byte === 0)).toBe(true);
      }
      expect(changeAccountSecretKey).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      // No key is read from the device for a kit nobody saved.
      expect(store.loadSecretKey).not.toHaveBeenCalled();
    },
  );

  it.each(["on", "rotate", "off"] as const)(
    "stops %s when the page is left during the password check",
    async (action) => {
      const { result, unmount } = renderChange();
      await waitFor(() => expect(result.current.enabled).toBe(false));
      store.loadSecretKey.mockClear();
      vi.mocked(generateSecretKey).mockClear();
      vi.mocked(genKey).mockClear();
      let done: Promise<boolean> | undefined;
      act(() => {
        done = result.current.changeSecretKey(action, PASSWORD);
      });

      unmount();

      expect(await done).toBe(false);
      expect(generateSecretKey).not.toHaveBeenCalled();
      expect(genKey).not.toHaveBeenCalled();
      expect(changeAccountSecretKey).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      // No device is signed out, and nothing on this one changes.
      expect(detachServer).not.toHaveBeenCalled();
      expect(persistSession).not.toHaveBeenCalled();
      expect(store.forgetQuickUnlock).not.toHaveBeenCalled();
      expect(store.loadSecretKey).not.toHaveBeenCalled();
    },
  );

  it("turns it off under strict mode's double effects", async () => {
    recordChange({});
    const { result } = renderChange("online", false, true);

    await act(async () => {
      expect(await result.current.changeSecretKey("off", PASSWORD)).toBe(true);
    });

    expect(connect).toHaveBeenCalledWith(PASSWORD, null);
  });

  it("shows the kit and changes the key under strict mode's double effects", async () => {
    recordChange({});
    const { result } = renderChange("online", false, true);

    const { ok, kit } = await changeWithKit(result, "on");

    expect(ok).toBe(true);
    expect(connect).toHaveBeenCalledWith(PASSWORD, kit.secretKey);
  });

  describe("when the page is left during the change", () => {
    /** Holds the request open until `release`, keeping the key buffer it was given. */
    function holdChange(outcome: () => Promise<void> = async () => {}) {
      const held: { release: () => void; newKey?: Uint8Array | null } = { release: () => {} };
      const released = new Promise<void>((resolve) => (held.release = resolve));
      changeAccountSecretKey.mockImplementationOnce(async (...args: unknown[]) => {
        held.newKey = (args[4] as Seen).newKey;
        await released;
        await outcome();
      });
      return held;
    }

    it.each([
      ["answered", "on", async () => {}],
      [
        "lost",
        "rotate",
        async () => {
          throw new PasswordChangeUnconfirmedError();
        },
      ],
    ] as const)(
      "logs in with the new key when the answer is %s, then wipes it",
      async (_name, action, outcome) => {
        const request = holdChange(outcome);
        const { result, unmount } = renderChange();
        let done: Promise<boolean> | undefined;
        act(() => {
          done = result.current.changeSecretKey(action, PASSWORD);
        });
        await waitFor(() => expect(result.current.kit).not.toBeNull());
        const secretKey = result.current.kit!.secretKey.slice();
        act(() => result.current.onKitSaved());
        await waitFor(() => expect(changeAccountSecretKey).toHaveBeenCalled());

        unmount();
        request.release();

        expect(await done).toBe(true);
        expect(connect).toHaveBeenCalledWith(PASSWORD, secretKey);
        expect(request.newKey?.every((byte) => byte === 0)).toBe(true);
      },
    );

    it("sends the kit's keys when left before the request went out", async () => {
      const seen: Seen = {};
      recordChange(seen);
      const { result, unmount } = renderChange();
      await waitFor(() => expect(result.current.enabled).toBe(false));
      let loaded = () => {};
      store.loadSecretKey.mockImplementationOnce(
        () => new Promise((resolve) => (loaded = () => resolve(null))),
      );
      let done: Promise<boolean> | undefined;
      act(() => {
        done = result.current.changeSecretKey("on", PASSWORD);
      });
      await waitFor(() => expect(result.current.kit).not.toBeNull());
      const kit = {
        secretKey: result.current.kit!.secretKey.slice(),
        recoveryKey: result.current.kit!.recoveryKey.slice(),
      };
      await act(async () => result.current.onKitSaved());

      unmount();
      loaded();

      expect(await done).toBe(true);
      expect(seen).toMatchObject({ newKey: kit.secretKey, recoveryKey: kit.recoveryKey });
      expect(connect).toHaveBeenCalledWith(PASSWORD, kit.secretKey);
    });
  });

  it.each(["throttled", "second_factor"] as const)(
    "says a %s fresh login voids the kit just saved",
    (error) => {
      expect(secretKeyChangeMessage(error, "rotate")).toMatch(/kit you just saved is void/);
      expect(secretKeyChangeMessage(error, "off")).toMatch(/current emergency kit still holds/);
    },
  );

  describe("when the change got no answer", () => {
    beforeEach(() => {
      recordChange({}, async () => {
        throw new PasswordChangeUnconfirmedError();
      });
    });

    it("counts it as done when the new key logs in", async () => {
      const { result } = renderChange();

      const { ok, kit } = await changeWithKit(result, "on");

      expect(ok).toBe(true);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(connect).toHaveBeenCalledWith(PASSWORD, kit.secretKey);
      expect(secretsStore.hasOpaquePassword).toBe(false);
      expect(store.forgetQuickUnlock).toHaveBeenCalledWith(ALICE.profileId, { keepSession: true });
    });

    it("goes back online with the stored key when the new one is refused", async () => {
      const stored = generateSecretKey();
      store.secretKeys.set(ALICE.profileId, stored);
      connect.mockResolvedValueOnce("rejected");
      const { result } = renderChange();

      const { ok, kit } = await changeWithKit(result, "rotate");

      expect(ok).toBe(false);
      expect(result.current.error).toBe("failed");
      expect(connect).toHaveBeenNthCalledWith(1, PASSWORD, kit.secretKey);
      expect(connect).toHaveBeenNthCalledWith(2, PASSWORD, stored);
      expect(store.forgetQuickUnlock).not.toHaveBeenCalled();
    });

    it("says it's unconfirmed and retries the new key later when the server is gone", async () => {
      connect.mockResolvedValueOnce("unreachable");
      const { result } = renderChange();

      await act(async () => {
        expect(await result.current.changeSecretKey("off", PASSWORD)).toBe(false);
      });

      expect(result.current.error).toBe("unconfirmed");
      const kept = await deriveOpaquePassword(PASSWORD, ALICE.email);
      expect(secretsStore.copyOpaquePassword()).toEqual(kept);
      expect(secretsStore.keptSecretKey(kept)).toBeNull();
      expect(store.forgetQuickUnlock).toHaveBeenCalledWith(ALICE.profileId, { keepSession: true });
    });
  });
});
