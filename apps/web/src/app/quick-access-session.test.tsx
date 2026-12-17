import { SessionProvider, ShortcutProvider } from "@repo/client";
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import QuickAccess from "@/features/quick-access";
import { createFakeStore, profileEntry } from "@/test/fake-store";
import { renderWithProviders, screen, waitFor } from "@/test/render";
import { SessionRestore } from "./SessionRestore";

// The quick access window's page as QuickAccessApp composes it: the real session and restore, the main
// window's keychain session as an in-memory stand-in.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
const trpcClient = { user: { heartbeat: { query: vi.fn(async () => ({ ok: true })) } } };
vi.mock("@repo/client/src/util/trpc", () => ({
  useTRPC: () => ({}),
  useTRPCClient: () => trpcClient,
}));
const store = createFakeStore();
vi.mock("@repo/client/src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store,
}));
vi.mock("@repo/client/src/providers/RecordsProvider", () => ({
  useRecordsContext: () => ({ records: [], ready: true }),
}));
vi.mock("@repo/crypto/services/decrypt-worker-service", () => ({
  decryptWorkerService: { init: vi.fn(), wipe: vi.fn() },
}));
vi.mock("@/features/auth", () => ({ QuickUnlock: () => <p>quick unlock</p> }));

const ALICE: LocalProfile = {
  profileId: "profile-alice",
  mode: "local",
  email: null,
  userId: null,
};

const keychain = new Map<string, string>();
const desktopKeychain: LoginBundleStorage = {
  save: async (profileId, bundle) => void keychain.set(profileId, bundle),
  load: async (profileId) => keychain.get(profileId) ?? null,
  clear: async (profileId) => void keychain.delete(profileId),
};

function openPanel() {
  return renderWithProviders(
    <SessionProvider>
      <ShortcutProvider>
        <SessionRestore>
          <QuickAccess />
        </SessionRestore>
      </ShortcutProvider>
    </SessionProvider>,
  );
}

/** What the main window's unlock left: the profile's key material and the keychain session. */
async function mainWindowUnlocked() {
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
  Object.assign(store, { profiles: [profileEntry(ALICE)], profile: ALICE, loaded: true });
  setLoginBundleStorage(desktopKeychain);
});

afterEach(() => {
  setLoginBundleStorage(null);
});

describe("quick access window", () => {
  it("opens on the search with the main window's session, no password asked", async () => {
    await persistLoginBundle(ALICE.profileId, await mainWindowUnlocked());

    openPanel();

    const search = await screen.findByRole("combobox", { name: "Search logins" });
    // The focus is a passive effect: under load it runs after the field is in the DOM.
    await waitFor(() => expect(search).toHaveFocus());
    expect(secretsStore.isVaultUnlocked).toBe(true);
    expect(screen.queryByText("quick unlock")).not.toBeInTheDocument();
  });

  // A stored session tells the main window, whose offline page reloads for it (VaultLock): opening must not.
  it("restores an offline session without storing it again", async () => {
    const BOB: LocalProfile = {
      profileId: "profile-bob",
      mode: "linked",
      email: "bob@example.com",
      userId: "user-bob",
    };
    Object.assign(store, { profiles: [profileEntry(BOB)], profile: BOB });
    await persistLoginBundle(BOB.profileId, await mainWindowUnlocked());
    const save = vi.spyOn(desktopKeychain, "save");

    openPanel();

    expect(await screen.findByRole("combobox", { name: "Search logins" })).toBeInTheDocument();
    expect(secretsStore.isVaultUnlocked).toBe(true);
    expect(secretsStore.hasServerSession).toBe(false);
    expect(trpcClient.user.heartbeat.query).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("asks to unlock while the vault is locked (the keychain holds no session)", async () => {
    await mainWindowUnlocked();

    openPanel();

    expect(await screen.findByText("quick unlock")).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(secretsStore.isVaultUnlocked).toBe(false);
  });
});
