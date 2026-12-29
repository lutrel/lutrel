import {
  LINK_ACCOUNT_ERROR_MESSAGES,
  LINK_REPLACED_KIT_NOTE,
  LINK_REPLACED_RECOVERY_NOTE,
  linkAccountErrorMessage,
  linkKitDescription,
  type NewRecoveryKey,
  outdatedVaultKitNotes,
  type SecondFactorPrompt,
  SecondFactorPromptProvider,
  SessionContext,
  useCreateVault,
  useLinkAccount,
} from "@repo/client";
import {
  PasswordChangeFailedError,
  PasswordChangeUnconfirmedError,
} from "@repo/client/src/account/change-password";
import {
  generateLocalVault,
  type NewLocalVault,
} from "@repo/client/src/account/create-local-vault";
import {
  LinkAccountMismatchError,
  LinkLoginAgainError,
  LinkRejectedError,
  LinkUnconfirmedError,
} from "@repo/client/src/account/link-local-vault";
import {
  RegistrationFinishFailedError,
  RegistrationUnconfirmedError,
} from "@repo/client/src/register";
import {
  SecondFactorCancelledError,
  SecondFactorExpiredError,
} from "@repo/client/src/second-factor";
import {
  generateSecretKey,
  getPasswordKekParams,
  openPendingLink,
  setPasswordKekParams,
  unwrapAccountKeyWithRecoveryKey,
} from "@repo/crypto";
import { secretsStore } from "@repo/store";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ContextType, ReactNode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeStore, profileEntry } from "@/test/fake-store";

// Real hook, keyring and password check; the store, the session and the server are replaced.
const store = createFakeStore();
vi.mock("@repo/client/src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store,
}));
const logout = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock("@repo/client/src/util/trpc", () => ({
  useTRPC: () => ({}),
  useTRPCClient: () => ({ login: { logout: { mutate: logout } } }),
}));
const registerLocalVault = vi.hoisted(() => vi.fn());
vi.mock("@repo/client/src/account/link-local-vault", async (importActual) => ({
  ...(await importActual<object>()),
  registerLocalVault,
}));

const PASSWORD = "hunter2hunter2";
const SIGNED_OUT =
  "Any other device signed in to the account was signed out and has to sign in again.";
const linkServer = vi.fn(async () => undefined);
const session = {
  linkServer,
  unlockWithAccountKey: (
    _mode: string,
    accountKey: Uint8Array,
    vaults: NewLocalVault["vaults"],
  ) => {
    secretsStore.unlockWithAccountKey(accountKey);
    secretsStore.loadVaultKeys(vaults);
  },
} as unknown as ContextType<typeof SessionContext>;

const appPrompt = vi.fn<SecondFactorPrompt>(async () => "123456");

function Providers({ children }: { children: ReactNode }) {
  return (
    <SessionContext.Provider value={session}>
      <SecondFactorPromptProvider prompt={appPrompt}>{children}</SecondFactorPromptProvider>
    </SessionContext.Provider>
  );
}

function renderLink(ownPrompt?: SecondFactorPrompt) {
  return renderHook(() => useLinkAccount(ownPrompt), { wrapper: Providers });
}

const previous = getPasswordKekParams();
beforeAll(() => setPasswordKekParams({ t: 1, m: 8, p: 1 }));
afterAll(() => setPasswordKekParams(previous));

let local: NewLocalVault;
// The login hands back the recovery wrap the link uploaded, without the verifier.
const loginRecoveryWrap = ({ recoveryVerifier: _, ...wrap }: NewLocalVault["recovery"]) => wrap;
const serverSession = ["s-1", new Uint8Array(32).fill(5), new Uint8Array(32)] as const;

beforeEach(async () => {
  local = await generateLocalVault(PASSWORD);
  store.profiles = [profileEntry(local.profile)];
  store.profile = local.profile;
  store.accountKeyMaterial = local.material;
  store.vault.getVaults.mockResolvedValue(local.vaults);
  store.vault.getRecoveryKeyMaterial.mockResolvedValue(local.recovery);
  secretsStore.unlockWithAccountKey(local.accountKey);
  secretsStore.loadVaultKeys(local.vaults);

  registerLocalVault.mockImplementation(async () => ({
    info: {
      email: "alice@example.com",
      userId: "u-alice",
      recoveryKeys: loginRecoveryWrap(local.recovery),
      vaultKeys: local.vaults,
      userKeyPair: local.material.userKeyPair,
    },
    session: serverSession,
  }));
});

afterEach(() => secretsStore.lock());

describe("useLinkAccount", () => {
  it("registers the vault's own keyring, links the profile, then goes online", async () => {
    const { result } = renderLink();

    await act(async () => {
      expect(await result.current.linkAccount(" Alice@Example.com ", PASSWORD, "")).toBe(true);
    });

    const [, email, password, keyring, accountKey, invite] = registerLocalVault.mock.calls[0]!;
    expect({ email, password, invite }).toEqual({
      email: "alice@example.com",
      password: PASSWORD,
      invite: undefined,
    });
    // A copy of the account key for the server's wrap, wiped afterwards; never the device's wrap.
    expect(accountKey).toEqual(new Uint8Array(32));
    expect(secretsStore.isVaultUnlocked).toBe(true);
    expect(JSON.stringify(keyring)).not.toContain("passwordKek");
    expect(keyring).toMatchObject({
      recovery: local.recovery,
      personalVault: { vaultId: local.vaults[0]!.vaultId },
      userKeyPair: local.material.userKeyPair,
    });
    expect(store.saveAccount).toHaveBeenCalledWith(
      local.profile.profileId,
      expect.objectContaining({ encryptedAccountKey: local.material.encryptedAccountKey }),
      local.vaults,
      {
        profile: {
          ...local.profile,
          mode: "linked",
          email: "alice@example.com",
          userId: "u-alice",
        },
        recoveryWrap: loginRecoveryWrap(local.recovery),
      },
    );
    expect(linkServer).toHaveBeenCalledWith(...serverSession);
    // The profile is linked before the session goes online (which starts the upload).
    expect(store.saveAccount.mock.invocationCallOrder[0]).toBeLessThan(
      linkServer.mock.invocationCallOrder[0]!,
    );
    expect(result.current.linkError).toBeUndefined();
  });

  it("checks the password locally before contacting the server", async () => {
    const { result } = renderLink();

    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", "wrong password")).toBe(false);
    });

    expect(result.current.linkError).toBe("wrong_password");
    expect(registerLocalVault).not.toHaveBeenCalled();
  });

  it("reports an email of another account and changes nothing", async () => {
    registerLocalVault.mockRejectedValueOnce(new LinkRejectedError());
    const { result } = renderLink();

    await act(async () => {
      await result.current.linkAccount("alice@example.com", PASSWORD);
    });

    expect(result.current.linkError).toBe("rejected");
    expect(store.saveAccount).not.toHaveBeenCalled();
    expect(linkServer).not.toHaveBeenCalled();
  });

  it.each([
    new PasswordChangeFailedError(),
    new PasswordChangeUnconfirmedError(),
    new LinkLoginAgainError(),
  ])("says the account exists when changing its keys didn't finish (%o)", async (error) => {
    registerLocalVault.mockRejectedValueOnce(error);
    const { result } = renderLink();

    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(false);
    });

    expect(result.current.linkError).toBe("unfinished");
    expect(store.saveAccount).not.toHaveBeenCalled();
  });

  it("doesn't deny an account whose creation went unanswered, not even on the retry", async () => {
    registerLocalVault
      .mockRejectedValueOnce(new RegistrationUnconfirmedError())
      .mockRejectedValueOnce(new RegistrationFinishFailedError());
    const { result } = renderLink();
    const attempt = () =>
      act(async () => {
        expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(false);
      });

    await attempt();
    expect(result.current.linkError).toBe("registration_unconfirmed");

    await attempt();
    expect(result.current.linkError).toBe("registration_unconfirmed");
  });

  it("reads a refused registration with an unanswered login as unconfirmed, a later refusal as it is", async () => {
    registerLocalVault
      .mockRejectedValueOnce(new LinkUnconfirmedError())
      .mockRejectedValueOnce(new RegistrationFinishFailedError());
    const { result } = renderLink();
    const attempt = () =>
      act(async () => {
        expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(false);
      });

    await attempt();
    expect(result.current.linkError).toBe("registration_unconfirmed");

    // Nothing of this attempt went unanswered at the registration: the refusal stands.
    await attempt();
    expect(result.current.linkError).toBe("registration_failed");
  });

  it("ends the session of another account behind the email, and never attaches it", async () => {
    let signedIn = false;
    logout.mockImplementationOnce(async () => {
      signedIn = secretsStore.hasServerSession;
      return { ok: true };
    });
    registerLocalVault.mockRejectedValueOnce(new LinkAccountMismatchError([...serverSession]));
    const { result } = renderLink();

    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(false);
    });

    expect(result.current.linkError).toBe("rejected");
    expect(signedIn).toBe(true);
    expect(secretsStore.hasServerSession).toBe(false);
    expect(store.saveAccount).not.toHaveBeenCalled();
    expect(linkServer).not.toHaveBeenCalled();
  });

  it("counts as linked when only attaching the session fails (offline until the next sign-in)", async () => {
    linkServer.mockRejectedValueOnce(new Error("hkdf failed"));
    const { result } = renderLink();

    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(true);
    });

    expect(store.saveAccount).toHaveBeenCalled();
    expect(result.current.linkError).toBeUndefined();
  });

  it.each([
    [true, LINK_REPLACED_RECOVERY_NOTE],
    [false, undefined],
  ])("replaced the account's recovery wrap: %s, notes it only then", async (replaced, note) => {
    registerLocalVault.mockImplementationOnce(async () => ({
      ...(await registerLocalVault.getMockImplementation()!()),
      replacedRecovery: replaced,
    }));
    const { result } = renderLink();

    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(true);
    });

    expect(result.current.linkedNote()).toBe(note);
  });

  it("still notes the replaced wrap on the retry after the profile couldn't be saved", async () => {
    const registered = registerLocalVault.getMockImplementation()!;
    // The retry finds the wraps equal, so it replaces nothing.
    registerLocalVault.mockImplementationOnce(async () => ({
      ...(await registered()),
      replacedRecovery: true,
    }));
    store.saveAccount.mockRejectedValueOnce(new Error("disk full"));
    const { result } = renderLink();
    const attempt = () =>
      act(async () => {
        await result.current.linkAccount("alice@example.com", PASSWORD);
      });

    await attempt();
    expect(result.current.linkError).toBe("failed");

    await attempt();
    expect(result.current.linkedNote()).toBe(LINK_REPLACED_RECOVERY_NOTE);
  });

  it("says other devices were signed out when the link replaced the recovery wrap", () => {
    expect(LINK_REPLACED_RECOVERY_NOTE).toContain(SIGNED_OUT);
    expect(LINK_ACCOUNT_ERROR_MESSAGES.unfinished).toContain(
      "other devices signed in to the account have to sign in again",
    );
  });

  it.each([
    [true, `Account created. ${SIGNED_OUT}`],
    [false, undefined],
  ])(
    "turned the vault kit's secret key on: %s, notes the sign-out only then",
    async (changed, note) => {
      const registered = registerLocalVault.getMockImplementation()!;
      registerLocalVault.mockImplementationOnce(async () => ({
        ...(await registered()),
        replacedRecovery: false,
        changedKeys: changed,
      }));
      const { result } = renderLink();

      await act(async () => {
        expect(
          await result.current.linkAccount("alice@example.com", PASSWORD, "", generateSecretKey()),
        ).toBe(true);
      });

      expect(result.current.linkedNote()).toBe(note);
    },
  );

  it("wipes the session key when attaching it fails", async () => {
    const sessionKey = new Uint8Array(32).fill(5);
    registerLocalVault.mockImplementationOnce(async () => ({
      info: (await registerLocalVault.getMockImplementation()!()).info,
      session: ["s-1", sessionKey, new Uint8Array(32)],
    }));
    linkServer.mockRejectedValueOnce(new Error("hkdf failed"));
    const { result } = renderLink();

    await act(async () => {
      await result.current.linkAccount("alice@example.com", PASSWORD);
    });

    expect(sessionKey.every((b) => b === 0)).toBe(true);
  });

  it("wipes another account's session key when a session is attached already", async () => {
    await secretsStore.unlockSession("s-own", new Uint8Array(32).fill(1), new Uint8Array(32));
    const sessionKey = new Uint8Array(32).fill(5);
    registerLocalVault.mockRejectedValueOnce(
      new LinkAccountMismatchError(["s-other", sessionKey, new Uint8Array(32)]),
    );
    const { result } = renderLink();

    await act(async () => {
      await result.current.linkAccount("alice@example.com", PASSWORD);
    });

    expect(sessionKey.every((b) => b === 0)).toBe(true);
    expect(logout).not.toHaveBeenCalled();
    expect(secretsStore.hasServerSession).toBe(true);
  });

  it("reads a vault key past its first version as `failed`, before the server", async () => {
    store.vault.getVaults.mockResolvedValue([{ ...local.vaults[0]!, keyVersion: 2 }]);
    const { result } = renderLink();

    await act(async () => {
      await result.current.linkAccount("alice@example.com", PASSWORD);
    });

    expect(result.current.linkError).toBe("failed");
    expect(registerLocalVault).not.toHaveBeenCalled();
  });

  it("doesn't link a vault locked while the account was created", async () => {
    const registered = registerLocalVault.getMockImplementation()!;
    registerLocalVault.mockImplementationOnce(async (...args: unknown[]) => {
      secretsStore.lock();
      return await registered(...args);
    });
    const { result } = renderLink();

    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(false);
    });

    expect(result.current.linkError).toBe("failed");
    expect(store.saveAccount).not.toHaveBeenCalled();
    expect(linkServer).not.toHaveBeenCalled();
  });

  it.each([new SecondFactorCancelledError(), new SecondFactorExpiredError()])(
    "says the code step didn't finish (%o), not that the server couldn't be reached",
    async (error) => {
      registerLocalVault.mockRejectedValueOnce(error);
      const { result } = renderLink();

      await act(async () => {
        expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(false);
      });

      expect(result.current.linkError).toBe("second_factor");
      expect(store.saveAccount).not.toHaveBeenCalled();
      expect(linkServer).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, vi.fn<SecondFactorPrompt>()])(
    "asks for a code with its own prompt, else the app's",
    async (ownPrompt) => {
      const { result } = renderLink(ownPrompt);

      await act(async () => {
        await result.current.linkAccount("alice@example.com", PASSWORD);
      });

      expect(registerLocalVault.mock.calls[0]![7]).toBe(ownPrompt ?? appPrompt);
    },
  );

  it("locked while the code prompt is open: attaches nothing and wipes the session key", async () => {
    const sessionKey = new Uint8Array(32).fill(5);
    const registered = registerLocalVault.getMockImplementation()!;
    registerLocalVault.mockImplementationOnce(async (...args: unknown[]) => {
      await (args[7] as SecondFactorPrompt)({ invalid: false });
      return { ...(await registered()), session: ["s-1", sessionKey, new Uint8Array(32)] };
    });
    appPrompt.mockImplementationOnce(async () => {
      secretsStore.lock();
      return "123456";
    });
    const { result } = renderLink();

    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(false);
    });

    expect(store.saveAccount).not.toHaveBeenCalled();
    expect(linkServer).not.toHaveBeenCalled();
    expect(secretsStore.hasServerSession).toBe(false);
    expect(sessionKey.every((b) => b === 0)).toBe(true);
  });

  it("refuses a profile that isn't local", async () => {
    store.profile = { ...local.profile, mode: "linked", email: "a@b.c", userId: "u" };
    const { result } = renderLink();

    await act(async () => {
      await result.current.linkAccount("alice@example.com", PASSWORD);
    });

    expect(result.current.linkError).toBe("failed");
    expect(registerLocalVault).not.toHaveBeenCalled();
  });

  it("refuses a demo vault, also with demo mode turned off in the browser", async () => {
    store.profiles = [{ ...profileEntry(local.profile), demo: true }];
    const { result } = renderLink();

    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(false);
    });

    expect(result.current.linkError).toBe("demo");
    expect(registerLocalVault).not.toHaveBeenCalled();
    expect(store.saveAccount).not.toHaveBeenCalled();
  });
});

describe("useLinkAccount with a secret key (ADR 0008 D4, Linking)", () => {
  // Copies at call time: the hook wipes its keys once the attempt is over.
  let usedKeys: (Uint8Array | undefined)[];
  let storedKeys: unknown[];
  beforeEach(() => {
    usedKeys = [];
    storedKeys = [];
    store.saveAccount.mockImplementation(async (...args) => {
      storedKeys.push(args[3]?.secretKey?.slice());
    });
    const registered = registerLocalVault.getMockImplementation()!;
    registerLocalVault.mockImplementation(async (...args: unknown[]) => {
      usedKeys.push((args[6] as Uint8Array | undefined)?.slice());
      return await registered(...args);
    });
    store.vault.setPendingLink.mockImplementation(async (sealed: unknown) => {
      store.vault.getPendingLink.mockResolvedValue(sealed);
    });
  });
  /** Starts a link with a new key and resolves its kit, before anything was sent. */
  async function startWithKit(
    result: ReturnType<typeof renderLink>["result"],
    email = "alice@example.com",
  ) {
    let done!: Promise<boolean>;
    act(() => {
      done = result.current.linkAccount(email, PASSWORD, "", "new");
    });
    await waitFor(() => expect(result.current.kit).not.toBeNull());
    return { kit: result.current.kit!, done };
  }

  it("saves the kit with both new keys before the first request, then registers with them", async () => {
    const { result } = renderLink();
    const { kit, done } = await startWithKit(result);
    const secretKey = kit.secretKey.slice();
    expect(kit.email).toBe("alice@example.com");
    expect(registerLocalVault).not.toHaveBeenCalled();
    expect(store.vault.setPendingLink).not.toHaveBeenCalled();

    await act(async () => {
      result.current.onKitSaved();
      expect(await done).toBe(true);
    });

    const [, , , keyring] = registerLocalVault.mock.calls[0]!;
    expect(usedKeys[0]).toEqual(secretKey);
    // A new recovery key: the kit's, not the creation's.
    expect(keyring.recovery.recoveryVerifier).not.toBe(local.recovery.recoveryVerifier);
    expect(await unwrapAccountKeyWithRecoveryKey(kit.recoveryKey, keyring.recovery)).toEqual(
      local.accountKey,
    );
    // The pending link is written before the registration.
    expect(store.vault.setPendingLink.mock.invocationCallOrder[0]).toBeLessThan(
      registerLocalVault.mock.invocationCallOrder[0]!,
    );
    // Only the checked login stores the key, with the server's recovery wrap.
    expect(store.saveAccount).toHaveBeenCalledWith(
      local.profile.profileId,
      expect.anything(),
      local.vaults,
      expect.objectContaining({ recoveryWrap: loginRecoveryWrap(local.recovery) }),
    );
    expect(storedKeys).toEqual([secretKey]);
    expect(store.saveSecretKey).not.toHaveBeenCalled();
    expect(result.current.linkedNote()).toBe(LINK_REPLACED_KIT_NOTE);
  });

  it("notes only the voided kit when a new kit's link replaced the account's wrap too", async () => {
    const registered = registerLocalVault.getMockImplementation()!;
    registerLocalVault.mockImplementation(async (...args: unknown[]) => ({
      ...(await registered(...args)),
      replacedRecovery: true,
    }));
    const { result } = renderLink();
    const { done } = await startWithKit(result);

    await act(async () => {
      result.current.onKitSaved();
      expect(await done).toBe(true);
    });

    expect(result.current.linkedNote()).toBe(LINK_REPLACED_KIT_NOTE);
  });

  it("says both when a new kit's link changed an existing account's keys", async () => {
    const registered = registerLocalVault.getMockImplementation()!;
    registerLocalVault.mockImplementation(async (...args: unknown[]) => ({
      ...(await registered(...args)),
      replacedRecovery: true,
      changedKeys: true,
    }));
    const { result } = renderLink();
    const { done } = await startWithKit(result);

    await act(async () => {
      result.current.onKitSaved();
      expect(await done).toBe(true);
    });

    expect(result.current.linkedNote()).toBe(`${LINK_REPLACED_KIT_NOTE} ${SIGNED_OUT}`);
  });

  it.each([
    {
      link: "a new kit",
      failLink: async (result: ReturnType<typeof renderLink>["result"]) => {
        const { done } = await startWithKit(result);
        await act(async () => {
          result.current.onKitSaved();
          expect(await done).toBe(false);
        });
      },
      changed: { replacedRecovery: true, changedKeys: true },
      note: `${LINK_REPLACED_KIT_NOTE} ${SIGNED_OUT}`,
    },
    {
      link: "only the secret key turned on",
      failLink: (result: ReturnType<typeof renderLink>["result"]) =>
        act(async () => {
          expect(
            await result.current.linkAccount(
              "alice@example.com",
              PASSWORD,
              "",
              generateSecretKey(),
            ),
          ).toBe(false);
        }),
      changed: { replacedRecovery: false, changedKeys: true },
      note: `Account created. ${SIGNED_OUT}`,
    },
  ])(
    "$link: still notes the sign-out on the retry after the profile couldn't be saved",
    async ({ failLink, changed, note }) => {
      const registered = registerLocalVault.getMockImplementation()!;
      // The retry finds the account's keys as they should be, so it changes nothing.
      registerLocalVault
        .mockImplementation(async (...args: unknown[]) => ({
          ...(await registered(...args)),
          replacedRecovery: false,
          changedKeys: false,
        }))
        .mockImplementationOnce(async (...args: unknown[]) => ({
          ...(await registered(...args)),
          ...changed,
        }));
      store.saveAccount.mockRejectedValueOnce(new Error("disk full"));
      const { result } = renderLink();

      await failLink(result);
      expect(result.current.linkError).toBe("failed");

      await act(async () => {
        expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(true);
      });
      expect(result.current.linkedNote()).toBe(note);
    },
  );

  it("seals the key and the new recovery wrap in the pending link, under the account key", async () => {
    const { result } = renderLink();
    const { kit, done } = await startWithKit(result);
    const secretKey = kit.secretKey.slice();
    await act(async () => {
      result.current.onKitSaved();
      await done;
    });

    const [sealed] = store.vault.setPendingLink.mock.calls[0]!;
    const opened = JSON.parse(new TextDecoder().decode(openPendingLink(local.accountKey, sealed)));
    const [, , , keyring] = registerLocalVault.mock.calls[0]!;
    expect(opened.email).toBe("alice@example.com");
    expect(opened.recovery).toEqual(keyring.recovery);
    expect(
      new TextDecoder().decode(Uint8Array.from(atob(opened.secretKey), (c) => c.charCodeAt(0))),
    ).toBe(new TextDecoder().decode(secretKey));
  });

  it("reuses the pending link after a refused registration: no new kit, the same keys", async () => {
    registerLocalVault.mockRejectedValueOnce(new RegistrationFinishFailedError());
    const { result } = renderLink();
    const { kit, done } = await startWithKit(result);
    const secretKey = kit.secretKey.slice();
    await act(async () => {
      result.current.onKitSaved();
      expect(await done).toBe(false);
    });
    expect(result.current.linkError).toBe("registration_failed");
    // Refused: nothing replaced the creation's recovery wrap, so the earlier kit still holds.
    expect(store.saveAccount).not.toHaveBeenCalled();
    expect(store.saveLocalKeyMaterial).not.toHaveBeenCalled();

    await waitFor(() => expect(result.current.pendingLinkFor(" Alice@Example.com")).toBe(true));

    await act(async () => {
      // Without asking for a key: the pending link decides.
      expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(true);
    });

    expect(result.current.kit).toBeNull();
    expect(store.vault.setPendingLink).toHaveBeenCalledTimes(1);
    const [first, second] = registerLocalVault.mock.calls;
    expect(second![3].recovery).toEqual(first![3].recovery);
    // The refused attempt isn't recorded (`mockRejectedValueOnce`): this is the retry's.
    expect(usedKeys).toEqual([secretKey]);
    expect(storedKeys).toEqual([secretKey]);
  });

  /** A first link for alice@example.com that saved its kit, then failed with `error`. */
  async function failFirstLink(result: ReturnType<typeof renderLink>["result"], error: Error) {
    registerLocalVault.mockRejectedValueOnce(error);
    const { kit, done } = await startWithKit(result);
    const keys = { secretKey: kit.secretKey.slice(), recoveryKey: kit.recoveryKey.slice() };
    await act(async () => {
      result.current.onKitSaved();
      expect(await done).toBe(false);
    });
    await waitFor(() => expect(result.current.pendingLinkFor("alice@example.com")).toBe(true));
    return keys;
  }

  it.each([
    ["a taken email", new LinkRejectedError(), "rejected"],
    ["an invite for another email", new RegistrationFinishFailedError(), "registration_failed"],
    ["a typo, the server unreachable", new Error("offline"), "unreachable"],
  ])("%s, then another email: new keys in a kit for it", async (_, error, linkError) => {
    const { result } = renderLink();
    const first = await failFirstLink(result, error);
    expect(result.current.linkError).toBe(linkError);
    expect(result.current.pendingLinkFor("bob@example.com")).toBe(false);

    const { kit, done } = await startWithKit(result, "Bob@Example.com");
    expect(kit).toMatchObject({ email: "bob@example.com", otherEmails: ["alice@example.com"] });
    const secretKey = kit.secretKey.slice();
    expect(secretKey).not.toEqual(first.secretKey);
    expect(kit.recoveryKey).not.toEqual(first.recoveryKey);
    // Until the new kit is saved, the first email's pending link stays and nothing is sent.
    expect(store.vault.setPendingLink).toHaveBeenCalledTimes(1);
    expect(registerLocalVault).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.onKitSaved();
      expect(await done).toBe(true);
    });

    const [, email, , keyring] = registerLocalVault.mock.calls[1]!;
    expect(email).toBe("bob@example.com");
    expect(await unwrapAccountKeyWithRecoveryKey(kit.recoveryKey, keyring.recovery)).toEqual(
      local.accountKey,
    );
    expect(usedKeys).toEqual([secretKey]);
    expect(storedKeys).toEqual([secretKey]);
    const [sealed] = store.vault.setPendingLink.mock.calls[1]!;
    const opened = JSON.parse(new TextDecoder().decode(openPendingLink(local.accountKey, sealed)));
    expect(opened).toMatchObject({ email: "bob@example.com", recovery: keyring.recovery });
    expect(store.vault.setPendingLink.mock.invocationCallOrder[1]).toBeLessThan(
      registerLocalVault.mock.invocationCallOrder[1]!,
    );
  });

  it("after a restart: the same email reuses the saved keys, another one gets new ones", async () => {
    const before = renderLink();
    const { secretKey } = await failFirstLink(before.result, new Error("offline"));
    before.unmount();

    const other = renderLink();
    await waitFor(() =>
      expect(other.result.current.pendingLinkFor("alice@example.com")).toBe(true),
    );
    const { kit } = await startWithKit(other.result, "bob@example.com");
    expect(kit.otherEmails).toEqual(["alice@example.com"]);
    expect(kit.secretKey).not.toEqual(secretKey);
    // Closed before that kit was saved.
    other.unmount();

    const same = renderLink();
    await act(async () => {
      expect(await same.result.current.linkAccount("alice@example.com", PASSWORD, "", "new")).toBe(
        true,
      );
    });
    expect(same.result.current.kit).toBeNull();
    expect(usedKeys).toEqual([secretKey]);
    expect(store.vault.setPendingLink).toHaveBeenCalledTimes(1);
  });

  it("another email without a key: the vault's own recovery key, none of the first email's keys", async () => {
    const { result } = renderLink();
    await failFirstLink(result, new LinkRejectedError());

    await act(async () => {
      expect(await result.current.linkAccount("bob@example.com", PASSWORD)).toBe(true);
    });

    expect(result.current.kit).toBeNull();
    expect(registerLocalVault.mock.calls[1]![3].recovery).toEqual(local.recovery);
    expect(usedKeys).toEqual([undefined]);
    expect(storedKeys).toEqual([undefined]);
    expect(store.vault.setPendingLink).toHaveBeenCalledTimes(1);
  });

  const ORIGINAL_HOLDS =
    "Account created. The emergency kit you saved for alice@example.com isn't for this account: your vault's original emergency kit still holds.";

  it("another email without a key: says the first email's kit isn't for it", async () => {
    const { result } = renderLink();
    await failFirstLink(result, new LinkRejectedError());

    await act(async () => {
      expect(await result.current.linkAccount("bob@example.com", PASSWORD)).toBe(true);
    });
    expect(result.current.linkedNote()).toBe(ORIGINAL_HOLDS);
  });

  it("another email without a key, after a restart: says the same", async () => {
    const before = renderLink();
    await failFirstLink(before.result, new Error("offline"));
    before.unmount();

    const { result } = renderLink();
    await act(async () => {
      expect(await result.current.linkAccount("bob@example.com", PASSWORD)).toBe(true);
    });
    expect(result.current.linkedNote()).toBe(ORIGINAL_HOLDS);
  });

  /** A link with the key of the vault's own kit ("Create a vault") that fails. */
  async function failVaultKitLink(
    result: ReturnType<typeof renderLink>["result"],
    secretKey: Uint8Array,
  ) {
    registerLocalVault.mockRejectedValueOnce(new LinkRejectedError());
    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD, "", secretKey)).toBe(
        false,
      );
    });
  }

  it("another email after the vault's own kit: says that kit names the old email and holds", async () => {
    const { result } = renderLink();
    await failVaultKitLink(result, new TextEncoder().encode("L1ABCDEFGHJKMNPQRSTVWXYZ0123"));

    await act(async () => {
      expect(await result.current.linkAccount("bob@example.com", PASSWORD)).toBe(true);
    });
    expect(result.current.linkedNote()).toBe(
      "Account created. The emergency kit you saved still names alice@example.com. Its recovery key opens this account too: write bob@example.com on it. Its secret key isn't for this account: cross it out.",
    );
  });

  it("back to the vault kit's email after another email's kit: names that kit as unused", async () => {
    const secretKey = new TextEncoder().encode("L1ABCDEFGHJKMNPQRSTVWXYZ0123");
    const { result } = renderLink();
    await failVaultKitLink(result, secretKey);

    registerLocalVault.mockRejectedValueOnce(new LinkRejectedError());
    const { done } = await startWithKit(result, "bob@example.com");
    await act(async () => {
      result.current.onKitSaved();
      expect(await done).toBe(false);
    });

    // Its pending link replaces bob's and fails once: bob's kit is still remembered.
    await failVaultKitLink(result, secretKey);
    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(true);
    });
    expect(result.current.linkedKit()).toEqual({
      unusedEmails: ["bob@example.com"],
      usedSecretKey: true,
    });
  });

  it("back to the vault kit's email without its key: says that kit holds, its secret key crossed out", async () => {
    const { result } = renderLink();
    await failVaultKitLink(result, new TextEncoder().encode("L1ABCDEFGHJKMNPQRSTVWXYZ0123"));
    registerLocalVault.mockRejectedValueOnce(new LinkRejectedError());
    const { done } = await startWithKit(result, "bob@example.com");
    await act(async () => {
      result.current.onKitSaved();
      expect(await done).toBe(false);
    });

    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(true);
    });
    expect(result.current.linkedNote()).toBe(
      "Account created. The emergency kit you saved for bob@example.com isn't for this account: your vault's original emergency kit still holds. Its secret key isn't for this account: cross it out.",
    );
  });

  /** "Create a vault" with an account for alice@example.com, without a secret key; the link fails. */
  async function failCreateVault() {
    store.profile = null;
    store.profiles = [];
    store.vault.getVaultKit.mockResolvedValue(null);
    store.createLocalVault.mockImplementation(async (...args: unknown[]) => {
      const [material, recovery, vaults, profile, , , vaultKit] = args as Parameters<
        typeof store.createLocalVault
      >;
      store.profiles = [profileEntry(profile)];
      store.profile = profile;
      store.accountKeyMaterial = material;
      store.vault.getVaults.mockResolvedValue([...vaults]);
      store.vault.getRecoveryKeyMaterial.mockResolvedValue(recovery);
      store.vault.getVaultKit.mockResolvedValue(vaultKit ?? null);
    });
    secretsStore.lock();
    const create = renderHook(() => useCreateVault(), { wrapper: Providers });
    registerLocalVault.mockRejectedValueOnce(new LinkRejectedError());
    await act(async () => {
      const shown = await create.result.current.createAccount(PASSWORD, "", "Alice@Example.com");
      expect(await create.result.current.recoveryKeySaved(shown as NewRecoveryKey)).toBe(false);
    });
    return create;
  }

  const STILL_NAMES_ALICE =
    "Account created. The emergency kit you saved still names alice@example.com. Its recovery key opens this account too: write bob@example.com on it.";

  it('another email from Settings after a failed "Create a vault": says the vault\'s kit names the old one', async () => {
    const create = await failCreateVault();
    create.unmount();

    const { result } = renderLink();
    await act(async () => {
      expect(await result.current.linkAccount("bob@example.com", PASSWORD)).toBe(true);
    });
    expect(result.current.linkedNote()).toBe(STILL_NAMES_ALICE);
  });

  it('the vault kit\'s email from Settings after a failed "Create a vault": nothing to say', async () => {
    const create = await failCreateVault();
    create.unmount();

    const { result } = renderLink();
    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(true);
    });
    expect(result.current.linkedNote()).toBeUndefined();
  });

  /** A refused retry that drew a kit with a secret key; for alice@example.com, both kits name it. */
  async function failRetryWithKit(
    create: Awaited<ReturnType<typeof failCreateVault>>,
    email = "alice@example.com",
  ) {
    registerLocalVault.mockRejectedValueOnce(new LinkRejectedError());
    let done!: Promise<unknown>;
    act(() => {
      done = create.result.current.createAccount(PASSWORD, "", email, undefined, true);
    });
    await waitFor(() => expect(create.result.current.linkKit).not.toBeNull());
    await act(async () => {
      create.result.current.onLinkKitSaved();
      await done;
    });
  }

  const FIRST_OF_TWO =
    "Account created. The first emergency kit you saved still names alice@example.com. Its recovery key opens this account too: write bob@example.com on it. The second emergency kit you saved for alice@example.com isn't for this account.";

  it("two kits naming the first email, then another email without a key: says which holds", async () => {
    const create = await failCreateVault();
    await failRetryWithKit(create);

    await act(async () => {
      expect(await create.result.current.createAccount(PASSWORD, "", "bob@example.com")).toBe(
        "linked",
      );
    });
    expect(create.result.current.linkedNote()).toBe(FIRST_OF_TWO);
  });

  it("two kits naming the first email, then another email from Settings: says which holds", async () => {
    const create = await failCreateVault();
    await failRetryWithKit(create);
    create.unmount();

    const { result } = renderLink();
    await act(async () => {
      expect(await result.current.linkAccount("bob@example.com", PASSWORD)).toBe(true);
    });
    expect(result.current.linkedNote()).toBe(FIRST_OF_TWO);
  });

  const ALICES_SECOND_UNUSED =
    "The second emergency kit you saved for alice@example.com isn't for this account.";
  const CAROLS_UNUSED = "The emergency kit you saved for carol@example.com isn't for this account.";

  /** Two kits naming alice@example.com, then one for carol@example.com. */
  async function failTwoEmails() {
    const create = await failCreateVault();
    await failRetryWithKit(create);
    await failRetryWithKit(create, "carol@example.com");
    return create;
  }

  it("two kits naming the first email and one for a third: says which holds", async () => {
    const create = await failTwoEmails();

    await act(async () => {
      expect(await create.result.current.createAccount(PASSWORD, "", "bob@example.com")).toBe(
        "linked",
      );
    });
    expect(create.result.current.linkedNote()).toBe(`${FIRST_OF_TWO} ${CAROLS_UNUSED}`);
  });

  it("the same, back on the first email: says which holds", async () => {
    const create = await failTwoEmails();

    await act(async () => {
      expect(await create.result.current.createAccount(PASSWORD, "", "alice@example.com")).toBe(
        "linked",
      );
    });
    expect(create.result.current.linkedNote()).toBe(
      `Account created. The first emergency kit you saved, for alice@example.com, is the one that holds. ${ALICES_SECOND_UNUSED} ${CAROLS_UNUSED}`,
    );
  });

  it("the vault's kit and one for a third email, then a kit for another: its dialog names both", async () => {
    const create = await failTwoEmails();
    act(() => {
      void create.result.current.createAccount(PASSWORD, "", "bob@example.com", undefined, true);
    });
    await waitFor(() => expect(create.result.current.linkKit).not.toBeNull());

    const description = linkKitDescription(create.result.current.linkKit!);
    expect(description).toContain(
      "The emergency kits you saved for alice@example.com aren't for this account.",
    );
    expect(description).toContain(CAROLS_UNUSED);
  });

  /** Kits for carol@example.com and dan@example.com, whose links the server refuses. */
  async function failCarolAndDan(result: ReturnType<typeof renderLink>["result"]) {
    for (const email of ["carol@example.com", "dan@example.com"]) {
      registerLocalVault.mockRejectedValueOnce(new LinkRejectedError());
      const { done } = await startWithKit(result, email);
      await act(async () => {
        result.current.onKitSaved();
        expect(await done).toBe(false);
      });
    }
  }

  it("kits for two other emails, then a kit for a third: its dialog names both", async () => {
    const { result } = renderLink();
    await failCarolAndDan(result);

    const { kit } = await startWithKit(result, "bob@example.com");
    const description = linkKitDescription(kit);
    expect(description).toContain(CAROLS_UNUSED);
    expect(description).toContain(
      "The emergency kit you saved for dan@example.com isn't for this account.",
    );
  });

  /** A kit for alice@example.com is saved, but its pending link isn't written. */
  async function failPendingLink(result: ReturnType<typeof renderLink>["result"]) {
    store.vault.setPendingLink.mockRejectedValueOnce(new Error("disk full"));
    const { done } = await startWithKit(result);
    await act(async () => {
      result.current.onKitSaved();
      expect(await done).toBe(false);
    });
    expect(result.current.linkError).toBe("failed");
  }

  it("a kit whose pending link wasn't written, then its email without a key: says which kit holds", async () => {
    const { result } = renderLink();
    await failPendingLink(result);

    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(true);
    });
    expect(usedKeys).toEqual([undefined]);
    expect(result.current.linkedNote()).toBe(ORIGINAL_HOLDS);
  });

  it("the same with the vault's kit naming that email too: tells the two apart", async () => {
    const create = await failCreateVault();
    create.unmount();
    const { result } = renderLink();
    await failPendingLink(result);

    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(true);
    });
    expect(result.current.linkedNote()).toBe(
      "Account created. The second emergency kit you saved for alice@example.com isn't for this account: your vault's original emergency kit still holds.",
    );
  });

  it("a kit saved for another vault isn't named", async () => {
    const { result } = renderLink();
    await failPendingLink(result);
    const other = { ...local.profile, profileId: "p-other" };
    store.profiles = [profileEntry(other)];
    store.profile = other;

    const { kit } = await startWithKit(result, "bob@example.com");
    expect(kit.otherEmails).toEqual([]);
  });

  it("kits for two other emails from Settings, then none of them: names both", async () => {
    const { result } = renderLink();
    await failCarolAndDan(result);

    await act(async () => {
      expect(await result.current.linkAccount("bob@example.com", PASSWORD)).toBe(true);
    });
    expect(result.current.linkedNote()).toBe(
      `Account created. ${CAROLS_UNUSED} The emergency kit you saved for dan@example.com isn't for this account. Your vault's original emergency kit still holds.`,
    );
  });

  it("several later kits for one email: doesn't call them the second", () => {
    const note = outdatedVaultKitNotes({
      printedEmail: "alice@example.com",
      email: "bob@example.com",
      hasSecretKey: false,
      unusedEmails: [
        "carol@example.com",
        "alice@example.com",
        "carol@example.com",
        "alice@example.com",
      ],
    });
    expect(note).toContain("The first emergency kit you saved still names alice@example.com.");
    expect(note).toContain(
      "The later emergency kits you saved for alice@example.com aren't for this account. The emergency kits you saved for carol@example.com aren't for this account.",
    );
  });

  it("a saved kit whose pending link wasn't written is reused for its email only", async () => {
    const { result } = renderLink();
    await failPendingLink(result);

    store.vault.setPendingLink.mockRejectedValueOnce(new Error("disk full"));
    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD, "", "new")).toBe(
        false,
      );
    });
    expect(result.current.kit).toBeNull();

    const { kit, done } = await startWithKit(result, "bob@example.com");
    expect(kit.otherEmails).toEqual(["alice@example.com"]);
    await act(async () => {
      result.current.onKitSaved();
      expect(await done).toBe(true);
    });
  });

  it("links with a key from a kit saved with the vault's own recovery key", async () => {
    const secretKey = new TextEncoder().encode("L1ABCDEFGHJKMNPQRSTVWXYZ0123");
    const { result } = renderLink();

    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD, "", secretKey)).toBe(
        true,
      );
    });

    expect(result.current.kit).toBeNull();
    const [, , , keyring] = registerLocalVault.mock.calls[0]!;
    expect(keyring.recovery).toEqual(local.recovery);
    expect(usedKeys[0]).toEqual(secretKey);
    expect(secretKey.some((b) => b !== 0)).toBe(true);
    expect(store.vault.setPendingLink).toHaveBeenCalledOnce();
    expect(result.current.linkedNote()).toBeUndefined();
    expect(result.current.pendingNewKit).toBe(false);
  });

  it("uses its own copy of a passed key: the caller wiping it right after the call changes nothing", async () => {
    const secretKey = new TextEncoder().encode("L1ABCDEFGHJKMNPQRSTVWXYZ0123");
    const expected = secretKey.slice();
    const { result } = renderLink();

    await act(async () => {
      const done = result.current.linkAccount("alice@example.com", PASSWORD, "", secretKey);
      secretKey.fill(0);
      expect(await done).toBe(true);
    });

    expect(usedKeys).toEqual([expected]);
    expect(storedKeys).toEqual([expected]);
    const [sealed] = store.vault.setPendingLink.mock.calls[0]!;
    const opened = JSON.parse(new TextDecoder().decode(openPendingLink(local.accountKey, sealed)));
    expect(atob(opened.secretKey)).toBe(new TextDecoder().decode(expected));
  });

  it("an unanswered registration with a new kit: says the earlier key opens only this vault", async () => {
    registerLocalVault.mockRejectedValueOnce(new RegistrationUnconfirmedError());
    const { result } = renderLink();
    const { done } = await startWithKit(result);
    await act(async () => {
      result.current.onKitSaved();
      expect(await done).toBe(false);
    });

    expect(result.current.linkError).toBe("registration_unconfirmed");
    expect(result.current.pendingNewKit).toBe(true);
    expect(linkAccountErrorMessage("registration_unconfirmed", true)).toMatch(
      /earlier recovery key opens only this vault/i,
    );
    expect(linkAccountErrorMessage("registration_unconfirmed", false)).toBe(
      LINK_ACCOUNT_ERROR_MESSAGES.registration_unconfirmed,
    );
  });

  it("writes no pending link and no kit without a key", async () => {
    const { result } = renderLink();

    await act(async () => {
      expect(await result.current.linkAccount("alice@example.com", PASSWORD)).toBe(true);
    });

    expect(store.vault.setPendingLink).not.toHaveBeenCalled();
    expect(usedKeys).toEqual([undefined]);
    expect(store.saveAccount.mock.calls[0]![3]).toMatchObject({ secretKey: undefined });
  });

  it("checks the password before showing a kit", async () => {
    const { result } = renderLink();

    await act(async () => {
      expect(
        await result.current.linkAccount("alice@example.com", "wrong password", "", "new"),
      ).toBe(false);
    });

    expect(result.current.linkError).toBe("wrong_password");
    expect(result.current.kit).toBeNull();
  });
});
