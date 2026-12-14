import { setBiometricAuthenticator } from "@repo/client/src/util/biometric-authenticator";
import { genKey } from "@repo/crypto";
import { DESKTOP_KEY_ALG } from "@repo/schema";
import { type LocalProfile, secretsStore } from "@repo/store";
import { toast } from "@repo/ui";
import { invoke } from "@tauri-apps/api/core";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktopTouchId } from "@/lib/desktop-shell";
import { createFakeStore, profileEntry } from "@/test/fake-store";
import { renderWithProviders, screen } from "@/test/render";
import { TouchIdSetting } from "./TouchIdSetting";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const trpcClient = {
  user: {
    registerDeviceCredential: { mutate: vi.fn(async () => ({ ok: true })) },
    removeDeviceCredential: { mutate: vi.fn(async () => ({ ok: true })) },
  },
};
vi.mock("@repo/client/src/util/trpc", () => ({
  useTRPC: () => ({}),
  useTRPCClient: () => trpcClient,
}));
vi.mock("@repo/ui", async (importActual) => ({
  ...(await importActual<object>()),
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));
const store = createFakeStore();
vi.mock("@repo/client/src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store,
}));

const ALICE: LocalProfile = {
  profileId: "profile-alice",
  mode: "linked",
  email: "alice@example.com",
  userId: "user-alice",
};

beforeEach(() => {
  secretsStore.lock();
  secretsStore.unlockWithAccountKey(genKey());
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation((async (command: string) =>
    command === "biometric_available" ? true : undefined) as typeof invoke);
  setBiometricAuthenticator(desktopTouchId);
  Object.assign(store, {
    profiles: [profileEntry(ALICE)],
    profile: ALICE,
    biometricKeyMaterial: null,
  });
  vi.mocked(toast.error).mockClear();
  store.saveBiometricKeyMaterial.mockClear();
  store.forgetQuickUnlock.mockClear();
  store.setBiometricDismissed.mockClear();
  trpcClient.user.registerDeviceCredential.mutate.mockClear();
  trpcClient.user.removeDeviceCredential.mutate.mockClear();
});

const online = () =>
  secretsStore.unlockSession("sid", new Uint8Array(32).fill(5), new Uint8Array(32));

afterEach(() => {
  setBiometricAuthenticator(null);
  vi.unstubAllGlobals();
  secretsStore.lock();
});

describe("Settings → Security, Touch ID", () => {
  it("is not shown in a browser", () => {
    renderWithProviders(<TouchIdSetting />);
    expect(screen.queryByText("Unlock with Touch ID")).toBeNull();
  });

  it("enrolls a linked profile and registers its device key with the server", async () => {
    vi.stubGlobal("isTauri", true);
    await online();
    renderWithProviders(<TouchIdSetting />);

    await userEvent.click(await screen.findByRole("switch", { name: "Unlock with Touch ID" }));

    await vi.waitFor(() => expect(store.saveBiometricKeyMaterial).toHaveBeenCalled());
    expect(invoke).toHaveBeenCalledWith("biometric_enroll", {
      profileId: ALICE.profileId,
      secret: expect.any(String),
    });
    const [material] = store.saveBiometricKeyMaterial.mock.calls[0] ?? [];
    expect(material).toMatchObject({ biometricDeviceLogin: "1" });
    expect(trpcClient.user.registerDeviceCredential.mutate).toHaveBeenCalledWith({
      credentialId: material?.credentialId,
      publicKey: expect.any(String),
      algorithm: DESKTOP_KEY_ALG,
    });
    expect(store.setBiometricDismissed).toHaveBeenCalledWith(false);
  });

  it("gives every enrollment its own credential id", async () => {
    const enroll = () =>
      desktopTouchId.enroll(genKey(), { profileId: ALICE.profileId, userName: "a" });
    const [first, second] = await Promise.all([enroll(), enroll()]);
    expect(first.material.credentialId).toHaveLength(44);
    expect(first.material.credentialId).not.toBe(second.material.credentialId);
    expect(first.devicePublicKey?.publicKey).not.toBe(second.devicePublicKey?.publicKey);
  });

  it("enrolls a local profile on the device only", async () => {
    vi.stubGlobal("isTauri", true);
    store.profile = { profileId: ALICE.profileId, mode: "local", email: null, userId: null };
    renderWithProviders(<TouchIdSetting />);

    await userEvent.click(await screen.findByRole("switch", { name: "Unlock with Touch ID" }));

    await vi.waitFor(() => expect(store.saveBiometricKeyMaterial).toHaveBeenCalled());
    const [material] = store.saveBiometricKeyMaterial.mock.calls[0] ?? [];
    expect(material).not.toHaveProperty("biometricDeviceLogin");
    expect(trpcClient.user.registerDeviceCredential.mutate).not.toHaveBeenCalled();
  });

  it("can't enroll a linked profile that can't reach the server", async () => {
    vi.stubGlobal("isTauri", true);
    renderWithProviders(<TouchIdSetting />);

    await userEvent.click(await screen.findByRole("switch", { name: "Unlock with Touch ID" }));

    const toggle = screen.getByRole("switch", { name: "Unlock with Touch ID" });
    // The enrollment refuses before any prompt: no keychain item, nothing stored.
    await vi.waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    expect(invoke).not.toHaveBeenCalledWith("biometric_enroll", expect.anything());
    expect(store.saveBiometricKeyMaterial).not.toHaveBeenCalled();
    // After a Touch ID unlock that stayed offline: no session and no password to log in with.
    expect(toast.error).toHaveBeenCalledWith(
      "Can't reach the server. Unlock with your password, then turn on Touch ID.",
    );
  });

  it("turns it off, keeps the keychain session and removes the server's credential", async () => {
    vi.stubGlobal("isTauri", true);
    await online();
    store.biometricKeyMaterial = {
      biometricEncryptedAccountKey: "bak",
      biometricNonce: "bn",
      credentialId: "credential-1",
      prfSalt: "",
      biometricDeviceLogin: "1",
    };
    renderWithProviders(<TouchIdSetting />);

    await userEvent.click(await screen.findByRole("switch", { name: "Unlock with Touch ID" }));

    await vi.waitFor(() =>
      expect(store.forgetQuickUnlock).toHaveBeenCalledWith(undefined, { keepSession: true }),
    );
    await vi.waitFor(() =>
      expect(trpcClient.user.removeDeviceCredential.mutate).toHaveBeenCalledWith({
        credentialId: "credential-1",
      }),
    );
    expect(store.setBiometricDismissed).toHaveBeenCalledWith(true);
  });
});
