import { generateSecretKey } from "@repo/crypto";
import { toast } from "@repo/ui";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders, screen } from "@/test/render";
import SecretKeySettings from "./SecretKeySettings";

type Hook = ReturnType<
  typeof import("@repo/client/src/hooks/use-change-secret-key").useChangeSecretKey
>;
const hook = vi.hoisted(() => ({ current: undefined as unknown as Hook }));
vi.mock("@repo/client/src/hooks/use-change-secret-key", async (importActual) => ({
  ...(await importActual<object>()),
  useChangeSecretKey: () => hook.current,
}));
vi.mock("@repo/ui", async (importActual) => ({
  ...(await importActual<object>()),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock("@repo/client/src/hooks/use-setup-code", async (importActual) => ({
  ...(await importActual<object>()),
  useSetupCode: () => ({ code: undefined, pending: false, clear: vi.fn() }),
}));

const PASSWORD = "hunter2hunter2";

function useHook(overrides: Partial<Hook> = {}) {
  hook.current = {
    available: true,
    enabled: false,
    changeSecretKey: vi.fn(async () => true),
    error: undefined,
    clearError: vi.fn(),
    changing: false,
    blocked: false,
    kit: null,
    onKitSaved: vi.fn(),
    ...overrides,
  };
  return hook.current;
}

async function submitPassword(user: ReturnType<typeof userEvent.setup>, submit: string) {
  await user.type(screen.getByLabelText("Password"), PASSWORD);
  await user.click(screen.getByRole("button", { name: submit }));
}

beforeEach(() => {
  vi.mocked(toast.success).mockClear();
});

describe("SecretKeySettings", () => {
  it("is not there for a local vault", () => {
    useHook({ available: false });
    const { container } = renderWithProviders(<SecretKeySettings />);
    expect(container).toBeEmptyDOMElement();
  });

  it("turns it on with the password, and says to sign in elsewhere with the new kit", async () => {
    const user = userEvent.setup();
    const change = useHook();
    renderWithProviders(<SecretKeySettings />);
    expect(screen.getByText("· Off")).toBeInTheDocument();
    expect(screen.queryByText("Add a device")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Turn on" }));
    expect(screen.getByRole("heading", { name: "Turn on the secret key?" })).toBeInTheDocument();
    await submitPassword(user, "Continue");

    expect(change.changeSecretKey).toHaveBeenCalledWith("on", PASSWORD);
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/new emergency kit/));
  });

  it("offers a new key and turning it off once it is on", async () => {
    const user = userEvent.setup();
    const change = useHook({ enabled: true });
    renderWithProviders(<SecretKeySettings />);
    expect(screen.getByText("· On")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New secret key" })).toBeEnabled();
    // A setup code holds the key, so only a device that has one offers it.
    expect(screen.getByText("Add a device")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Turn off" }));
    await submitPassword(user, "Turn off");

    expect(change.changeSecretKey).toHaveBeenCalledWith("off", PASSWORD);
  });

  it("needs a connection", () => {
    useHook({ enabled: true, blocked: true });
    renderWithProviders(<SecretKeySettings />);

    expect(screen.getByRole("button", { name: "New secret key" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Turn off" })).toBeDisabled();
    expect(screen.getByText(/needs a connection/)).toBeInTheDocument();
  });

  it("says the current kit still holds when the change is refused", async () => {
    const user = userEvent.setup();
    useHook({ enabled: true, changeSecretKey: vi.fn(async () => false) });
    const { rerender } = renderWithProviders(<SecretKeySettings />);

    await user.click(screen.getByRole("button", { name: "New secret key" }));
    await submitPassword(user, "Continue");
    useHook({ enabled: true, error: "failed" });
    rerender(<SecretKeySettings />);

    expect(screen.getByText(/your current one still holds/)).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("shows the new kit with both keys while the change waits for it", () => {
    useHook({
      enabled: true,
      changing: true,
      kit: {
        recoveryKey: new Uint8Array(32).fill(7),
        secretKey: generateSecretKey(),
        email: "alice@example.com",
      },
    });
    renderWithProviders(<SecretKeySettings />);

    expect(screen.getByRole("heading", { name: "Save your keys" })).toBeInTheDocument();
    expect(screen.getByText(/replace your current emergency kit/)).toBeInTheDocument();
  });
});
