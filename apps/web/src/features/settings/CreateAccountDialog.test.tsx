import {
  LINK_REPLACED_RECOVERY_NOTE,
  type LinkKit,
  type SecondFactorPrompt,
  useSecondFactorPrompt,
} from "@repo/client";
import { toast } from "@repo/ui";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SecondFactorPromptRoot } from "@/features/auth";
import { act, fill, renderWithProviders, screen, waitFor } from "@/test/render";
import CreateAccountDialog from "./CreateAccountDialog";

const linkAccount = vi.fn();
const onKitSaved = vi.fn();
let mockKit: LinkKit | null = null;
let mockPendingEmail: string | undefined;
let mockLinkError: string | undefined;
let mockNewKit = false;
let mockNote: string | undefined;
let mockLinking = false;

vi.mock("@repo/client", async (importActual) => ({
  ...(await importActual<object>()),
  useAppConfig: () => ({ registrationEnabled: true, isLoading: false }),
  useLinkAccount: () => ({
    linkAccount,
    linkError: mockLinkError,
    clearLinkError: vi.fn(),
    linking: mockLinking,
    kit: mockKit,
    onKitSaved,
    pendingLinkFor: (email: string) => email === mockPendingEmail,
    pendingNewKit: mockNewKit,
    linkedNote: () => mockNote,
  }),
}));

vi.mock("@repo/ui", async (importActual) => ({
  ...(await importActual<object>()),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

const PASSWORD = "hunter2hunter2";

async function submit() {
  await fill(screen.getByLabelText("Email"), "alice@example.com");
  await fill(screen.getByLabelText("Password"), PASSWORD);
  await userEvent.click(screen.getByRole("button", { name: "Create account" }));
}

describe("CreateAccountDialog (ADR 0008 D4, D6)", () => {
  beforeEach(() => {
    mockKit = null;
    mockPendingEmail = undefined;
    mockLinkError = undefined;
    mockNewKit = false;
    mockNote = undefined;
    mockLinking = false;
    vi.mocked(toast.success).mockClear();
    linkAccount.mockResolvedValue(true);
  });

  it("offers a secret key, preselected, and links with a new one", async () => {
    renderWithProviders(<CreateAccountDialog open onOpenChange={vi.fn()} />);

    const option = screen.getByRole("checkbox", { name: /secret key/i });
    expect(option).toBeChecked();
    expect(screen.getByText(/need the key with your password/i)).toBeInTheDocument();
    await submit();

    await waitFor(() =>
      expect(linkAccount).toHaveBeenCalledWith("alice@example.com", PASSWORD, "", "new"),
    );
  });

  it("skips it with one click", async () => {
    renderWithProviders(<CreateAccountDialog open onOpenChange={vi.fn()} />);

    await userEvent.click(screen.getByRole("checkbox", { name: /secret key/i }));
    await submit();

    await waitFor(() =>
      expect(linkAccount).toHaveBeenCalledWith("alice@example.com", PASSWORD, "", undefined),
    );
  });

  it("after the link, shows the hook's note, and none without one", async () => {
    mockNote = LINK_REPLACED_RECOVERY_NOTE;
    const onOpenChange = vi.fn();
    renderWithProviders(<CreateAccountDialog open onOpenChange={onOpenChange} />);
    await submit();

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(LINK_REPLACED_RECOVERY_NOTE));

    mockNote = undefined;
    vi.mocked(toast.success).mockClear();
    onOpenChange.mockClear();
    await submit();

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("shows the link's kit with both keys", async () => {
    mockKit = {
      recoveryKey: new Uint8Array(32).fill(1),
      secretKey: new TextEncoder().encode("L1ABCDEFGHJKMNPQRSTVWXYZ0123"),
      email: "alice@example.com",
    };
    renderWithProviders(<CreateAccountDialog open onOpenChange={vi.fn()} />);

    expect(await screen.findByText(/save your keys/i)).toBeInTheDocument();
    expect(screen.getByText(/save these keys before the account is created/i)).toBeInTheDocument();
    expect(screen.getByText(/^L1-/)).toBeInTheDocument();
  });

  it("for another email than the kit saved before, says that kit isn't for this account", async () => {
    mockKit = {
      recoveryKey: new Uint8Array(32).fill(1),
      secretKey: new TextEncoder().encode("L1ABCDEFGHJKMNPQRSTVWXYZ0123"),
      email: "bob@example.com",
      otherEmails: ["alice@example.com"],
    };
    renderWithProviders(<CreateAccountDialog open onOpenChange={vi.fn()} />);

    expect(
      await screen.findByText(/kit you saved for alice@example\.com isn't for this account/i),
    ).toBeInTheDocument();
  });

  it("with a pending link for the email: no choice, and a failure says which kit holds", async () => {
    mockPendingEmail = "alice@example.com";
    mockLinkError = "registration_failed";
    renderWithProviders(<CreateAccountDialog open onOpenChange={vi.fn()} />);
    expect(screen.getByRole("checkbox", { name: /secret key/i })).toBeChecked();
    await fill(screen.getByLabelText("Email"), "alice@example.com");

    expect(screen.queryByRole("checkbox", { name: /secret key/i })).not.toBeInTheDocument();
    expect(screen.getByText(/from the emergency kit you saved for it/i)).toBeInTheDocument();
    expect(screen.getByText(/earlier recovery key still opens this vault/i)).toBeInTheDocument();

    // Another email offers the choice again.
    await userEvent.type(screen.getByLabelText("Email"), ".org");
    expect(screen.getByRole("checkbox", { name: /secret key/i })).toBeChecked();
    expect(screen.queryByText(/from the emergency kit you saved for it/i)).not.toBeInTheDocument();
  });

  it("unanswered with a new kit: the earlier key opens only this vault, the kit's is the account's", async () => {
    mockPendingEmail = "alice@example.com";
    mockNewKit = true;
    mockLinkError = "registration_unconfirmed";
    renderWithProviders(<CreateAccountDialog open onOpenChange={vi.fn()} />);
    await fill(screen.getByLabelText("Email"), "alice@example.com");

    expect(screen.getByText(/earlier recovery key opens only this vault/i)).toBeInTheDocument();
    expect(screen.queryByText(/still opens this vault/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/account's key too/i)).not.toBeInTheDocument();
  });

  describe("the two-factor code of a link in progress", () => {
    /** The app's code dialog, asked over the open link dialog. */
    async function askForCode() {
      mockLinking = true;
      let prompt!: SecondFactorPrompt;
      function Capture() {
        prompt = useSecondFactorPrompt();
        return null;
      }
      const onOpenChange = vi.fn();
      renderWithProviders(
        <SecondFactorPromptRoot>
          <Capture />
          <CreateAccountDialog open onOpenChange={onOpenChange} />
        </SecondFactorPromptRoot>,
      );
      let answer!: Promise<string | null>;
      act(() => {
        answer = prompt({ invalid: false });
      });
      return { answer, onOpenChange, field: await screen.findByLabelText("Authentication code") };
    }

    it("can be entered over the link dialog", async () => {
      const { answer, onOpenChange, field } = await askForCode();

      await userEvent.type(field, "123456");
      await userEvent.click(screen.getByRole("button", { name: "Verify" }));

      expect(await answer).toBe("123456");
      expect(onOpenChange).not.toHaveBeenCalled();
    });

    it("closes on Escape alone, the link dialog stays", async () => {
      const { answer, onOpenChange, field } = await askForCode();

      await userEvent.type(field, "{Escape}");

      expect(await answer).toBeNull();
      await waitFor(() => expect(field).not.toBeInTheDocument());
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(screen.getByLabelText("Email")).toBeInTheDocument();
    });
  });
});
