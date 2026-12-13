import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders, screen, waitFor } from "@/test/render";
import { QuickUnlock } from "./QuickUnlock";

const store = vi.hoisted(() => ({
  value: {} as Record<string, unknown>,
}));
const unlock = vi.hoisted(() => ({
  biometric: vi.fn(async () => undefined),
  local: vi.fn(async (_password: string) => undefined),
}));
vi.mock("@repo/client", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store.value,
  useLogin: () => ({ clearLoginError: () => {}, loginError: undefined }),
  useSecondFactorRequest: () => ({
    request: null,
    prompt: () => {},
    submit: () => {},
    cancel: () => {},
  }),
  useUnlock: () => ({
    unlockLocal: unlock.local,
    unlockError: undefined,
    clearUnlockError: () => {},
  }),
  useBiometricUnlock: () => ({ unlock: unlock.biometric }),
}));
vi.mock("@/lib/desktop-shell", () => ({ biometricName: () => "Touch ID" }));

function vault(biometrics: boolean, demo = false) {
  store.value = {
    loaded: true,
    active: {
      entry: { profileId: "p", demo },
      profile: { mode: "local" },
      accountKeyMaterial: {},
    },
    biometricKeyMaterial: biometrics ? {} : undefined,
  };
}

beforeEach(() => vault(true));

describe("quick access unlock", () => {
  it("offers Touch ID first and reports the unlock as busy while it runs", async () => {
    let finish = () => {};
    unlock.biometric.mockImplementationOnce(
      () => new Promise<undefined>((resolve) => (finish = () => resolve(undefined))),
    );
    const onBusyChange = vi.fn();
    renderWithProviders(<QuickUnlock onBusyChange={onBusyChange} />);
    const button = screen.getByRole("button", { name: "Unlock with Touch ID" });
    expect(button).toHaveFocus();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();

    await userEvent.keyboard("{Enter}");
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    finish();
  });

  it("falls back to the password, without a way out of the panel", async () => {
    unlock.biometric.mockRejectedValueOnce(new Error("cancelled"));
    const onBusyChange = vi.fn();
    renderWithProviders(<QuickUnlock onBusyChange={onBusyChange} />);
    await userEvent.click(screen.getByRole("button", { name: "Unlock with Touch ID" }));
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expect(await screen.findByText(/Use your password instead/)).toBeInTheDocument();
    expect(screen.queryByText("Forgot password?")).not.toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("Password"), "correct horse{Enter}");
    expect(unlock.local).toHaveBeenCalledWith("correct horse", expect.anything());
  });

  it("a vault without Touch ID asks for the password at once", async () => {
    vault(false);
    renderWithProviders(<QuickUnlock onBusyChange={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText("Password")).toHaveFocus());
  });

  it("sends a demo vault to the main window", () => {
    vault(false, true);
    renderWithProviders(<QuickUnlock onBusyChange={() => {}} />);
    expect(screen.getByText("Open Lutrel to unlock a vault.")).toBeInTheDocument();
  });
});
