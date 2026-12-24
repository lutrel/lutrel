import { SessionContext, useSignUpKitNotice, useStore } from "@repo/client";
import { rememberSignUpKit } from "@repo/client/src/account/sign-up-kit";
import { signUpKitKey } from "@repo/client/src/preferences/preference-keys";
import { StoreProvider } from "@repo/client/src/providers/StoreProvider";
import {
  createUserKeyPair,
  generateRecoveryKeys,
  genKey,
  genSalt,
  wrapAccountKey,
  wrapVaultKey,
} from "@repo/crypto";
import type { AccountKeyMaterial, MemberVault, RecoveryWrapSchema } from "@repo/schema";
import { ProfileStore, secretsStore } from "@repo/store";
import { createTestDatabases } from "@repo/store/testing";
import { installFakeSealer } from "@repo/store/testing/fake-sealer";
import { toBase64 } from "@repo/util";
import { act, cleanup, waitFor } from "@testing-library/react";
import type { ContextType } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "@/test/render";

// The device's preferences and profiles are real, the server's answers and the session are not.
vi.mock("@repo/client/src/util/trpc", () => ({
  useTRPC: () => ({}),
  useTRPCClient: () => ({}),
}));

const ALICE = { userId: "u-alice", email: "alice@example.com" };
const BOB = { userId: "u-bob", email: "bob@example.com" };
const PERSONAL_ID = "0199a3c4-0000-7000-8000-0000000000aa";

const accountKey = genKey();
const [encryptedAccountKey, accountKeyEncryptionNonce] = wrapAccountKey(genKey(), accountKey);
const material: AccountKeyMaterial = {
  passwordKekParams: { t: 3, m: 65536, p: 4 },
  passwordKekSalt: toBase64(genSalt()),
  encryptedAccountKey,
  accountKeyEncryptionNonce,
  userKeyPair: createUserKeyPair(accountKey),
};
const personal: MemberVault = {
  ...wrapVaultKey(accountKey, genKey(), PERSONAL_ID, 1),
  kind: "personal",
  role: "owner",
  encryptedMeta: btoa("meta"),
  metaEncryptionNonce: btoa("n".repeat(24)),
  previousKeys: [],
};

const preferences = {
  get: (key: string) => localStorage.getItem(key),
  set: (key: string, value: string) => localStorage.setItem(key, value),
  remove: (key: string) => localStorage.removeItem(key),
};
const show = vi.fn<(onRead: () => void) => void>();

let profiles: ProfileStore;
let store: ReturnType<typeof useStore>;

async function newWrap(): Promise<RecoveryWrapSchema> {
  const {
    recoveryKey: _key,
    recoveryVerifier: _verifier,
    ...wrap
  } = await generateRecoveryKeys(genKey());
  return wrap;
}

function Probe() {
  store = useStore();
  return null;
}

function Unlocked() {
  useSignUpKitNotice(show);
  return null;
}

/** An app start: only the databases and the preferences carry over. */
async function launch(mode?: "online" | "offline") {
  cleanup();
  const session = {
    vaultUnlocked: mode !== undefined,
    mode,
    networkOffline: true,
    detachServer: vi.fn(),
  } as unknown as ContextType<typeof SessionContext>;
  renderWithProviders(
    <SessionContext.Provider value={session}>
      <StoreProvider profiles={profiles} biometricSupport={async () => false}>
        <Probe />
        {mode && <Unlocked />}
      </StoreProvider>
    </SessionContext.Provider>,
  );
  await waitFor(() => expect(store.loaded).toBe(true));
}

/** What a sign-in new to this device stores: the account's own recovery wrap comes with it. */
async function signIn(account: typeof ALICE, recoveryWrap: RecoveryWrapSchema) {
  await act(async () => {
    await store.openAccountProfile(account, material, [personal], recoveryWrap, accountKey);
  });
}

beforeEach(() => {
  secretsStore.lock();
  installFakeSealer();
  localStorage.clear();
  show.mockReset();
  profiles = new ProfileStore(createTestDatabases().open);
});

describe("the kit of an unconfirmed sign-up", () => {
  it("is called out after a restart and a sign-in to an older account, until read", async () => {
    rememberSignUpKit(preferences, ALICE.email, [await newWrap()]);
    await launch();
    await signIn(ALICE, await newWrap());

    await launch("offline");
    await waitFor(() => expect(show).toHaveBeenCalledOnce());
    // The app was closed before the user read it.
    await launch("offline");
    await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    show.mock.lastCall![0]();
    expect(localStorage.getItem(signUpKitKey(ALICE.email))).toBeNull();

    await launch("offline");
    await waitFor(() => expect(store.profile?.email).toBe(ALICE.email));
    expect(show).toHaveBeenCalledTimes(2);
  });

  it("is forgotten without a word when it is the account's", async () => {
    const wrap = await newWrap();
    rememberSignUpKit(preferences, ALICE.email, [wrap]);
    await launch();
    await signIn(ALICE, wrap);
    expect(localStorage.getItem(signUpKitKey(ALICE.email))).toBeNull();

    await launch("offline");
    await waitFor(() => expect(store.profile?.email).toBe(ALICE.email));
    expect(show).not.toHaveBeenCalled();
  });

  it("is compared by the background sign-in of a profile already here", async () => {
    await launch();
    await signIn(ALICE, await newWrap());
    rememberSignUpKit(preferences, ALICE.email, [await newWrap()]);
    const remembered = localStorage.getItem(signUpKitKey(ALICE.email));
    const { profileId } = store.active!.entry;

    // Without a login (a rekey), nothing is compared.
    await act(() => store.saveAccount(profileId, material, null));
    expect(localStorage.getItem(signUpKitKey(ALICE.email))).toBe(remembered);

    const recoveryWrap = await newWrap();
    await act(() => store.saveAccount(profileId, material, [personal], { recoveryWrap }));
    await launch("online");
    await waitFor(() => expect(show).toHaveBeenCalledOnce());
  });

  it("stays for its email when another account signs in", async () => {
    rememberSignUpKit(preferences, ALICE.email, [await newWrap()]);
    const remembered = localStorage.getItem(signUpKitKey(ALICE.email));
    await launch();
    await signIn(BOB, await newWrap());

    expect(localStorage.getItem(signUpKitKey(ALICE.email))).toBe(remembered);
    await launch("offline");
    await waitFor(() => expect(store.profile?.email).toBe(BOB.email));
    expect(show).not.toHaveBeenCalled();
  });
});
