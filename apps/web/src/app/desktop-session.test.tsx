import { SessionContext, SessionProvider, ShortcutProvider } from "@repo/client";
import { persistSession } from "@repo/client/src/util/persist-session";
import { createUserKeyPair, createVault, genKey } from "@repo/crypto";
import type { MemberVault } from "@repo/schema";
import {
  type LocalProfile,
  type LoginBundleStorage,
  persistLoginBundle,
  secretsStore,
  setLoginBundleStorage,
} from "@repo/store";
import { toBase64 } from "@repo/util";
import { act } from "@testing-library/react";
import { useContext } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_LOCK_EVENT } from "@/lib/desktop-shell";
import { createFakeStore, profileEntry } from "@/test/fake-store";
import { renderWithProviders, screen } from "@/test/render";
import { SessionRestore } from "./SessionRestore";
import { VaultLock } from "./VaultLock";

// The real session, restore and lock; the keychain is an in-memory stand-in for the desktop app's.
const trpcClient = {
  login: { logout: { mutate: vi.fn(async () => ({ ok: true })) } },
  user: { heartbeat: { query: vi.fn(async () => ({ ok: true })) } },
};
vi.mock("@repo/client/src/util/trpc", () => ({
  useTRPC: () => ({}),
  useTRPCClient: () => trpcClient,
}));
const store = createFakeStore();
vi.mock("@repo/client/src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store,
}));
vi.mock("@repo/crypto/services/decrypt-worker-service", () => ({
  decryptWorkerService: { init: vi.fn(), wipe: vi.fn() },
}));

const ALICE: LocalProfile = {
  profileId: "profile-alice",
  mode: "linked",
  email: "alice@example.com",
  userId: "user-alice",
};

const keychain = new Map<string, string>();
const desktopKeychain: LoginBundleStorage = {
  save: async (profileId, bundle) => void keychain.set(profileId, bundle),
  load: async (profileId) => keychain.get(profileId) ?? null,
  clear: async (profileId) => void keychain.delete(profileId),
};

const reload = vi.fn();

function LockState() {
  return <p>{useContext(SessionContext).vaultUnlocked ? "unlocked" : "unlock screen"}</p>;
}

function openApp() {
  return renderWithProviders(
    <SessionProvider>
      <ShortcutProvider>
        <SessionRestore>
          <VaultLock />
          <LockState />
        </SessionRestore>
      </ShortcutProvider>
    </SessionProvider>,
  );
}

/** The local key material a password unlock left, and the session it saved before the app quit. */
async function unlockedBeforeQuit() {
  const accountKey = genKey();
  const wraps: MemberVault[] = [
    { ...createVault(accountKey, { name: "Personal" }), kind: "personal", role: "owner" },
  ];
  store.vault.getVaults.mockResolvedValue(wraps);
  store.accountKeyMaterial = {
    passwordKekParams: { t: 3, m: 65536, p: 4 },
    passwordKekSalt: "salt",
    encryptedAccountKey: "enc",
    accountKeyEncryptionNonce: "nonce",
    userKeyPair: createUserKeyPair(accountKey),
  };
  return { accountKeyB64: toBase64(accountKey) };
}

beforeEach(() => {
  secretsStore.lock();
  keychain.clear();
  store.vault.getVaults.mockClear();
  Object.assign(store, { profiles: [profileEntry(ALICE)], profile: ALICE, loaded: true });
  vi.spyOn(window, "location", "get").mockReturnValue({ reload } as unknown as Location);
  reload.mockClear();
});

afterEach(() => {
  setLoginBundleStorage(null);
  document.body.style.visibility = "";
  document.body.inert = false;
});

describe("desktop app session (keychain)", () => {
  beforeEach(() => setLoginBundleStorage(desktopKeychain));

  it("reopens unlocked from the keychain, without the password", async () => {
    await persistLoginBundle(ALICE.profileId, await unlockedBeforeQuit());

    openApp();

    expect(await screen.findByText("unlocked")).toBeTruthy();
    expect(secretsStore.isVaultUnlocked).toBe(true);
  });

  it("shows the unlock screen when the keychain holds no session", async () => {
    await unlockedBeforeQuit();

    openApp();

    expect(await screen.findByText("unlock screen")).toBeTruthy();
  });

  // One lock per test: the lock's in-flight guard is module state, and only the reload resets it.
  it("a lock from the shell (screen lock, sleep, close) drops the keychain session, so the next open asks to unlock", async () => {
    await persistLoginBundle(ALICE.profileId, await unlockedBeforeQuit());
    const listen = vi.spyOn(window, "addEventListener");
    const app = openApp();
    await screen.findByText("unlocked");
    // The lock listener is a passive effect: under load it attaches after "unlocked" renders.
    await vi.waitFor(() =>
      expect(listen).toHaveBeenCalledWith(DESKTOP_LOCK_EVENT, expect.any(Function)),
    );
    // A 401 during the logout detaches the server and saves the session again.
    vi.spyOn(secretsStore, "hasServerSession", "get").mockReturnValue(true);
    trpcClient.login.logout.mutate.mockImplementationOnce(async () => {
      await persistSession(ALICE.profileId, { withoutServer: true });
      return { ok: true };
    });

    await act(async () => {
      window.dispatchEvent(new Event(DESKTOP_LOCK_EVENT));
    });

    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    expect(trpcClient.login.logout.mutate).toHaveBeenCalled();
    expect(keychain.size).toBe(0);

    // The reload: memory is gone, the app starts over.
    app.unmount();
    secretsStore.lock();
    openApp();
    expect(await screen.findByText("unlock screen")).toBeTruthy();
    expect(secretsStore.isVaultUnlocked).toBe(false);
  });
});

it("a browser restores nothing", async () => {
  keychain.set(ALICE.profileId, JSON.stringify(await unlockedBeforeQuit()));

  openApp();

  expect(await screen.findByText("unlock screen")).toBeTruthy();
  expect(store.vault.getVaults).not.toHaveBeenCalled();
});
