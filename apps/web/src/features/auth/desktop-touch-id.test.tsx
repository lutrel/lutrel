import { createPublicKey, verify } from "node:crypto";
import { SessionContext, SessionProvider, ShortcutProvider } from "@repo/client";
import { staleDeviceCredentialKey } from "@repo/client/src/preferences/preference-keys";
import { setBiometricAuthenticator } from "@repo/client/src/util/biometric-authenticator";
import {
  createUserKeyPair,
  createVault,
  desktopDeviceLoginMessage,
  deviceLoginChallenge,
  generateDeviceLoginKeyPair,
  genKey,
} from "@repo/crypto";
import { DESKTOP_KEY_ALG, type LoginSuccess, type MemberVault } from "@repo/schema";
import { type LocalProfile, secretsStore } from "@repo/store";
import { fromBase64, toBase64 } from "@repo/util";
import { invoke } from "@tauri-apps/api/core";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { useContext, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktopTouchId } from "@/lib/desktop-shell";
import { createFakeStore, profileEntry } from "@/test/fake-store";
import { renderWithProviders, screen } from "@/test/render";
import UnlockCard from "./UnlockCard";

// The real unlock hooks and session; the desktop app's Touch ID keychain is an in-memory stand-in behind invoke.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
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

/** The server's side of the device login: its credentials, started logins and the account's keys. */
const server = {
  credentials: new Map<string, { publicKey: string; algorithm: number }>(),
  attempts: new Map<
    string,
    { credentialId: string; nonce: Uint8Array; publicKey: Uint8Array; privateKey: Uint8Array }
  >(),
  account: null as LoginSuccess | null,
};

function unauthorized() {
  return TRPCClientError.from({
    error: {
      code: -32001,
      message: "invalid device credential",
      data: { code: "UNAUTHORIZED", httpStatus: 401 },
    },
  });
}

type FinishInput = {
  attemptId: string;
  clientPublicKey: string;
  authenticatorData?: string;
  signature: string;
};

const trpcClient = {
  login: {
    startDeviceLogin: {
      mutate: vi.fn(async ({ credentialId }: { credentialId: string }) => {
        if (!server.credentials.has(credentialId)) throw unauthorized();
        const attemptId = crypto.randomUUID();
        const nonce = genKey();
        server.attempts.set(attemptId, { credentialId, nonce, ...generateDeviceLoginKeyPair() });
        const { publicKey } = server.attempts.get(attemptId) ?? {};
        return { attemptId, nonce: toBase64(nonce), serverPublicKey: toBase64(publicKey ?? nonce) };
      }),
    },
    finishDeviceLogin: {
      mutate: vi.fn(async (input: FinishInput) => {
        const attempt = server.attempts.get(input.attemptId);
        server.attempts.delete(input.attemptId);
        const credential = attempt && server.credentials.get(attempt.credentialId);
        if (!attempt || !credential || input.authenticatorData !== undefined) throw unauthorized();
        const challenge = deviceLoginChallenge(
          attempt.nonce,
          attempt.publicKey,
          fromBase64(input.clientPublicKey),
        );
        const key = createPublicKey({
          key: Buffer.from(fromBase64(credential.publicKey)),
          format: "der",
          type: "spki",
        });
        const message = Buffer.from(desktopDeviceLoginMessage(challenge));
        if (!verify(null, message, key, Buffer.from(fromBase64(input.signature))))
          throw unauthorized();
        return server.account;
      }),
    },
    logout: { mutate: vi.fn() },
  },
  user: {
    linkDeviceCredential: { mutate: vi.fn(async () => ({ ok: true })) },
    removeDeviceCredential: { mutate: vi.fn(async () => ({ ok: true })) },
  },
};

const ALICE: LocalProfile = {
  profileId: "profile-alice",
  mode: "local",
  email: null,
  userId: null,
};

/** The keychain items by profile, as the shell's `biometric_*` commands keep them. */
const touchId = new Map<string, string>();
let prompt: "match" | "cancel" = "match";

function fakeShell(command: string, args?: Record<string, unknown>) {
  const profileId = args?.profileId as string;
  switch (command) {
    case "biometric_enroll":
      touchId.set(profileId, args?.secret as string);
      return Promise.resolve();
    case "biometric_unlock":
      if (prompt === "cancel") return Promise.reject(new Error("User canceled the operation."));
      return Promise.resolve(touchId.get(profileId) ?? null);
    default:
      return Promise.reject(new Error(`unexpected command ${command}`));
  }
}

/** A local vault enrolled in Touch ID, as Settings leaves it. */
async function enrolledVault() {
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
  const { material } = await desktopTouchId.enroll(accountKey, {
    profileId: ALICE.profileId,
    userName: "Alice",
  });
  store.biometricKeyMaterial = material;
}

const onSubmit = vi.fn(async () => undefined);

function UnlockScreen() {
  const [loading, setLoading] = useState(false);
  const { vaultUnlocked: unlocked, mode } = useContext(SessionContext);
  if (unlocked) return <p>vault open ({mode})</p>;
  return (
    <UnlockCard
      biometrics={store.biometricKeyMaterial !== null}
      onSubmit={onSubmit}
      onSwitch={vi.fn()}
      loading={loading}
      setLoading={setLoading}
      onEdit={vi.fn()}
      secondFactor={{ request: null, submit: vi.fn(), cancel: vi.fn() }}
      removeDescription=""
      onRemove={vi.fn()}
    />
  );
}

function openUnlock() {
  return renderWithProviders(
    <SessionProvider>
      <ShortcutProvider>
        <UnlockScreen />
      </ShortcutProvider>
    </SessionProvider>,
  );
}

beforeEach(() => {
  secretsStore.lock();
  touchId.clear();
  prompt = "match";
  vi.mocked(invoke).mockImplementation(fakeShell as typeof invoke);
  vi.stubGlobal("isTauri", true);
  setBiometricAuthenticator(desktopTouchId);
  Object.assign(store, { profiles: [profileEntry(ALICE)], profile: ALICE, loaded: true });
  store.forgetQuickUnlock.mockClear();
  server.credentials.clear();
  server.attempts.clear();
  trpcClient.login.finishDeviceLogin.mutate.mockClear();
});

afterEach(() => {
  setBiometricAuthenticator(null);
  vi.unstubAllGlobals();
  secretsStore.lock();
});

describe("desktop app unlock with Touch ID", () => {
  it("offers Touch ID first and opens the vault without the password", async () => {
    await enrolledVault();
    openUnlock();

    expect(screen.queryByLabelText("Password")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Unlock with Touch ID" }));

    expect(await screen.findByText(/vault open/)).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("biometric_unlock", { profileId: ALICE.profileId });
    expect(secretsStore.isVaultUnlocked).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("falls back to the password and forgets the enrollment once the fingerprints changed", async () => {
    await enrolledVault();
    // The OS invalidated the item: the shell drops it and answers null.
    touchId.clear();
    openUnlock();

    await userEvent.click(screen.getByRole("button", { name: "Unlock with Touch ID" }));

    expect(await screen.findByText(/Use your password instead/)).toBeTruthy();
    expect(screen.getByLabelText("Password")).toBeTruthy();
    expect(secretsStore.isVaultUnlocked).toBe(false);
    expect(store.forgetQuickUnlock).toHaveBeenCalledWith(ALICE.profileId, { keepSession: true });
  });

  it("keeps the enrollment when the prompt is cancelled", async () => {
    await enrolledVault();
    prompt = "cancel";
    openUnlock();

    await userEvent.click(screen.getByRole("button", { name: "Unlock with Touch ID" }));

    expect(await screen.findByRole("button", { name: "Try Touch ID again" })).toBeTruthy();
    expect(screen.getByLabelText("Password")).toBeTruthy();
    expect(store.forgetQuickUnlock).not.toHaveBeenCalled();

    prompt = "match";
    await userEvent.click(screen.getByRole("button", { name: "Try Touch ID again" }));
    expect(await screen.findByText(/vault open/)).toBeTruthy();
  });
});

const B64 = (bytes: number) => toBase64(new Uint8Array(bytes).fill(1));

const BOB: LocalProfile = {
  profileId: "profile-bob",
  mode: "linked",
  email: "bob@example.com",
  userId: "user-bob",
};

/** A linked vault enrolled in Touch ID with its device key registered, as Settings leaves it online. */
async function enrolledLinkedVault() {
  const accountKey = genKey();
  const wraps: MemberVault[] = [
    { ...createVault(accountKey, { name: "Personal" }), kind: "personal", role: "owner" },
  ];
  const userKeyPair = createUserKeyPair(accountKey);
  const userPasswordKeys = {
    passwordKekParams: { t: 3, m: 65536, p: 4 },
    passwordKekSalt: B64(32),
    encryptedAccountKey: B64(48),
    accountKeyEncryptionNonce: B64(24),
  };
  store.vault.getVaults.mockResolvedValue(wraps);
  store.accountKeyMaterial = { ...userPasswordKeys, userKeyPair };
  server.account = {
    sessionId: "desktop-session",
    userId: BOB.userId as string,
    userPasswordKeys,
    recoveryKeys: {
      recoveryKekSalt: B64(32),
      encryptedAccountKeyRecovery: B64(48),
      accountKeyEncryptionNonceRecovery: B64(24),
    },
    vaultKeys: wraps,
    userKeyPair,
  };
  const { material, devicePublicKey } = await desktopTouchId.enroll(accountKey, {
    profileId: BOB.profileId,
    userName: "Bob",
  });
  if (!devicePublicKey) throw new Error("no device key");
  server.credentials.set(material.credentialId, devicePublicKey);
  store.biometricKeyMaterial = { ...material, biometricDeviceLogin: "1" };
  return { devicePublicKey };
}

describe("desktop app unlock with Touch ID, linked profile", () => {
  beforeEach(() => {
    Object.assign(store, { profiles: [profileEntry(BOB)], profile: BOB });
  });

  it("registers a device key, not a stored secret", async () => {
    const { devicePublicKey } = await enrolledLinkedVault();
    expect(devicePublicKey.algorithm).toBe(DESKTOP_KEY_ALG);
    const key = createPublicKey({
      key: Buffer.from(fromBase64(devicePublicKey.publicKey)),
      format: "der",
      type: "spki",
    });
    expect(key.asymmetricKeyType).toBe("ed25519");
  });

  it("signs in to the server with the same prompt: online without the password", async () => {
    await enrolledLinkedVault();
    openUnlock();

    await userEvent.click(screen.getByRole("button", { name: "Unlock with Touch ID" }));

    expect(await screen.findByText("vault open (online)")).toBeTruthy();
    expect(secretsStore.hasServerSession).toBe(true);
    const prompts = vi
      .mocked(invoke)
      .mock.calls.filter(([command]) => command === "biometric_unlock");
    expect(prompts).toHaveLength(1);
    const [input] = trpcClient.login.finishDeviceLogin.mutate.mock.calls[0] ?? [];
    expect(input).not.toHaveProperty("authenticatorData");
    expect(input).not.toHaveProperty("clientDataJSON");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(store.forgetQuickUnlock).not.toHaveBeenCalled();
  });

  it("revoked on the server: opens offline, forgets the enrollment, so the password comes next", async () => {
    await enrolledLinkedVault();
    server.credentials.clear();
    openUnlock();

    await userEvent.click(screen.getByRole("button", { name: "Unlock with Touch ID" }));

    expect(await screen.findByText("vault open (offline)")).toBeTruthy();
    expect(secretsStore.hasServerSession).toBe(false);
    await vi.waitFor(() => expect(store.forgetQuickUnlock).toHaveBeenCalled());
    expect(trpcClient.login.finishDeviceLogin.mutate).not.toHaveBeenCalled();
  });

  it("fingerprints changed: the device key is gone with the item, the password signs in", async () => {
    await enrolledLinkedVault();
    touchId.clear();
    openUnlock();

    await userEvent.click(screen.getByRole("button", { name: "Unlock with Touch ID" }));

    expect(await screen.findByText(/Use your password instead/)).toBeTruthy();
    expect(screen.getByLabelText("Password")).toBeTruthy();
    expect(secretsStore.hasServerSession).toBe(false);
    expect(trpcClient.login.finishDeviceLogin.mutate).not.toHaveBeenCalled();
    expect(store.forgetQuickUnlock).toHaveBeenCalledWith(BOB.profileId, { keepSession: true });
  });

  it("notes the dropped enrollment's device credential for the next password unlock", async () => {
    await enrolledLinkedVault();
    const [credentialId] = server.credentials.keys();
    touchId.clear();
    openUnlock();

    await userEvent.click(screen.getByRole("button", { name: "Unlock with Touch ID" }));
    await screen.findByText(/Use your password instead/);

    expect(localStorage.getItem(staleDeviceCredentialKey(BOB.profileId))).toBe(credentialId);
    expect(trpcClient.user.removeDeviceCredential.mutate).not.toHaveBeenCalled();
  });

  it("refuses a signature by a key other than the registered one", async () => {
    await enrolledLinkedVault();
    const [credentialId] = server.credentials.keys();
    const other = await desktopTouchId.enroll(genKey(), { profileId: "other", userName: "x" });
    if (!credentialId || !other.devicePublicKey) throw new Error("no credential");
    server.credentials.set(credentialId, other.devicePublicKey);
    openUnlock();

    await userEvent.click(screen.getByRole("button", { name: "Unlock with Touch ID" }));

    expect(await screen.findByText("vault open (offline)")).toBeTruthy();
    await vi.waitFor(() => expect(store.forgetQuickUnlock).toHaveBeenCalled());
    expect(secretsStore.hasServerSession).toBe(false);
  });
});
