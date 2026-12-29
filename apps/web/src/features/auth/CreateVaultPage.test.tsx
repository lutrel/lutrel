import { LINK_REPLACED_KIT_NOTE, LINK_REPLACED_RECOVERY_NOTE, type LinkKit } from "@repo/client";
import { toast } from "@repo/ui";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { authPaths } from "@/app/route-paths";
import { cleanup, fill, renderWithProviders, screen, waitFor } from "@/test/render";
import CreateVaultPage from "./CreateVaultPage";
import { HoldUnlockRedirectContext } from "./unlock-redirect";

const createLocalVault = vi.fn();
const finishLocalVault = vi.fn();
const linkAccount = vi.fn();
const holdRedirect = vi.fn();
const writeText = vi.fn(async () => undefined);
let mockRegistrationEnabled = true;
let mockCreateError: string | undefined;
let mockLinkError: string | undefined;
let mockPersistent: boolean | null = true;
let mockNewKit = false;
let mockLinkKit: LinkKit | null = null;
let mockPendingEmail: string | undefined;
let mockNote: string | undefined;
let mockLinkedKit: { unusedEmails?: string[]; usedSecretKey: boolean } | undefined;

// The real `useCreateVault` over its two steps.
vi.mock("@repo/client/src/hooks/use-create-local-vault", () => ({
  useCreateLocalVault: () => ({ createLocalVault, finishLocalVault, createError: mockCreateError }),
}));
vi.mock("@repo/client/src/hooks/use-link-account", async (importActual) => {
  const actual = await importActual<typeof import("@repo/client/src/hooks/use-link-account")>();
  return {
    useLinkAccount: () => ({
      linkAccount,
      linkError: mockLinkError,
      clearLinkError: vi.fn(),
      kit: mockLinkKit,
      onKitSaved: vi.fn(),
      pendingLinkFor: (email: string) => email === mockPendingEmail,
      pendingNewKit: mockNewKit,
      accountNote: () => mockNote,
      linkedKit: () => mockLinkedKit,
    }),
    outdatedVaultKitNotes: actual.outdatedVaultKitNotes,
    unusedKitNotes: actual.unusedKitNotes,
    CROSS_OUT_SECRET_KEY_NOTE: actual.CROSS_OUT_SECRET_KEY_NOTE,
    linkAccountErrorMessage: actual.linkAccountErrorMessage,
    LINK_REPLACED_KIT_NOTE: actual.LINK_REPLACED_KIT_NOTE,
    LINK_REPLACED_RECOVERY_NOTE: actual.LINK_REPLACED_RECOVERY_NOTE,
    PENDING_LINK_FAILED_NOTE: actual.PENDING_LINK_FAILED_NOTE,
    linkKitDescription: actual.linkKitDescription,
    LINK_SECRET_KEY_OPTION: actual.LINK_SECRET_KEY_OPTION,
    PENDING_LINK_NOTE: actual.PENDING_LINK_NOTE,
  };
});
vi.mock("@repo/client", async () => ({
  ...(await (await import("@/test/emergency-kit-mock")).emergencyKitMocks()),
  ...(await (await import("@/test/password-generator-mock")).passwordGeneratorMocks()),
  ...(await import("@repo/client/src/hooks/use-link-account")),
  ...(await vi.importActual<object>("@repo/client/src/hooks/use-create-vault")),
  usePasswordStrength: () => null,
  useAppConfig: () => ({ registrationEnabled: mockRegistrationEnabled, isLoading: false }),
  useStore: () => ({ profiles: [] }),
}));

vi.mock("@repo/ui", async (importActual) => ({
  ...(await importActual<object>()),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock("@/hooks/use-storage-persistent", () => ({ useStoragePersistent: () => mockPersistent }));
vi.mock("@/hooks/use-storage-durability", () => ({ requestPersistentStorage: vi.fn() }));

Object.defineProperty(globalThis.navigator, "clipboard", {
  configurable: true,
  value: { writeText },
});

const PASSWORD = "hunter2hunter2";

function renderPage(path: string = authPaths.create) {
  const location = memoryLocation({ path, record: true });
  renderWithProviders(
    <Router hook={location.hook} searchHook={location.searchHook}>
      <HoldUnlockRedirectContext value={holdRedirect}>
        <CreateVaultPage />
      </HoldUnlockRedirectContext>
    </Router>,
  );
  return location;
}

async function fillVault({ name = "", confirm = PASSWORD } = {}) {
  if (name) await fill(screen.getByLabelText("Vault name"), name);
  await fill(screen.getByLabelText("Password"), PASSWORD);
  await fill(screen.getByLabelText("Confirm password"), confirm);
}

async function saveRecoveryKey() {
  await screen.findByText(/save your recovery key/i);
  await userEvent.click(screen.getByRole("button", { name: /copy to clipboard/i }));
  await userEvent.click(screen.getByRole("button", { name: /i saved it/i }));
}

/** `secretKey`: keep the preselected secret key (ADR 0008 D6); the other tests skip it. */
async function toEmailStep(name = "", { secretKey = false } = {}) {
  await fillVault({ name });
  await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
  await userEvent.click(screen.getByRole("button", { name: /yes, sync this vault/i }));
  await fill(screen.getByLabelText("Email"), "new@example.com");
  const option = screen.getByRole("checkbox", { name: /secret key/i });
  expect(option).toBeChecked();
  if (!secretKey) await userEvent.click(option);
}

describe("CreateVaultPage", () => {
  beforeEach(() => {
    mockRegistrationEnabled = true;
    mockCreateError = undefined;
    mockLinkError = undefined;
    mockPersistent = true;
    mockNewKit = false;
    mockLinkKit = null;
    mockPendingEmail = undefined;
    mockNote = undefined;
    mockLinkedKit = undefined;
    vi.mocked(toast.success).mockClear();
    createLocalVault.mockImplementation(async () => new Uint8Array([1, 2, 3]));
    finishLocalVault.mockResolvedValue("opened");
    linkAccount.mockResolvedValue(true);
  });

  it("doesn't go on when the passwords differ", async () => {
    renderPage();
    await fillVault({ confirm: "hunter2hunter3" });
    await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));

    await screen.findByText(/passwords do not match/i);
    expect(screen.getByText("Step 1 of 2")).toBeInTheDocument();
  });

  it("Not now: a vault on this device only, opened once its recovery key is saved", async () => {
    renderPage();
    await fillVault({ name: "Travel" });
    await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    expect(screen.getByText("Step 2 of 2")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /not now/i }));

    await screen.findByText(/save your recovery key/i);
    expect(createLocalVault).toHaveBeenCalledWith(PASSWORD, "Travel", { kit: undefined });
    expect(finishLocalVault).not.toHaveBeenCalled();

    await saveRecoveryKey();
    expect(finishLocalVault).toHaveBeenCalledTimes(1);
    expect(linkAccount).not.toHaveBeenCalled();
    expect(holdRedirect).not.toHaveBeenCalledWith(true);
  });

  it("Yes: the key is saved before the local vault becomes an account", async () => {
    renderPage();
    await toEmailStep("Travel");
    await userEvent.click(screen.getByRole("button", { name: /create account/i }));

    await screen.findByText(/save your recovery key/i);
    expect(createLocalVault).toHaveBeenCalledWith(PASSWORD, "Travel", {
      kit: { email: "new@example.com", hasSecretKey: false },
    });
    expect(finishLocalVault).not.toHaveBeenCalled();
    expect(holdRedirect).not.toHaveBeenCalled();
    expect(linkAccount).not.toHaveBeenCalled();

    await saveRecoveryKey();
    // Held before the vault opens.
    expect(holdRedirect.mock.invocationCallOrder[0]).toBeLessThan(
      finishLocalVault.mock.invocationCallOrder[0]!,
    );
    expect(linkAccount).toHaveBeenCalledWith("new@example.com", PASSWORD, undefined, undefined);
    expect(finishLocalVault.mock.invocationCallOrder[0]).toBeLessThan(
      linkAccount.mock.invocationCallOrder[0]!,
    );
    // Held until the account is linked.
    await waitFor(() => expect(holdRedirect.mock.calls).toEqual([[true], [false]]));
  });

  it("with a secret key: one kit holds it and the vault's recovery key, then it links with it", async () => {
    // The hook wipes its copy once the link is done.
    let linkedKey: unknown;
    linkAccount.mockImplementationOnce(
      async (...[, , , key]: [unknown, unknown, unknown, Uint8Array]) => {
        linkedKey = key.slice();
        return true;
      },
    );
    renderPage();
    await toEmailStep("Travel", { secretKey: true });
    await userEvent.click(screen.getByRole("button", { name: /create account/i }));

    await screen.findByText(/save your keys/i);
    const shown = screen.getByText(/^L1-/).textContent;
    expect(finishLocalVault).not.toHaveBeenCalled();
    expect(linkAccount).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: /copy secret key/i }));
    await userEvent.click(screen.getByRole("button", { name: /copy recovery key/i }));
    await userEvent.click(screen.getByRole("button", { name: /i saved it/i }));

    await waitFor(() => expect(linkAccount).toHaveBeenCalledOnce());
    const secretKey = linkedKey as Uint8Array;
    expect(secretKey).toBeInstanceOf(Uint8Array);
    // The canonical form is the shown one without its dashes and check character.
    expect(shown?.replaceAll("-", "").slice(0, -1)).toBe(new TextDecoder().decode(secretKey));
  });

  it("the vault's kit key is only for its email: another one gets a new kit", async () => {
    // Copies at call time: the hook wipes its own.
    const keys: unknown[] = [];
    linkAccount.mockImplementation(async (...[, , , key]: unknown[]) => {
      keys.push(key instanceof Uint8Array ? key.slice() : key);
      mockLinkError = "rejected";
      mockPendingEmail = "new@example.com";
      // The second link waits for its kit.
      return keys.length > 1 ? await new Promise<boolean>(() => {}) : false;
    });
    renderPage();
    await toEmailStep("", { secretKey: true });
    await userEvent.click(screen.getByRole("button", { name: /create account/i }));
    await screen.findByText(/save your keys/i);
    await userEvent.click(screen.getByRole("button", { name: /copy secret key/i }));
    await userEvent.click(screen.getByRole("button", { name: /copy recovery key/i }));
    await userEvent.click(screen.getByRole("button", { name: /i saved it/i }));
    await screen.findByText(/belongs to another account/i);
    expect(screen.queryByRole("checkbox", { name: /secret key/i })).not.toBeInTheDocument();

    const email = screen.getByLabelText("Email");
    await userEvent.clear(email);
    await fill(email, "other@example.com");
    expect(screen.getByRole("checkbox", { name: /secret key/i })).toBeChecked();
    mockLinkKit = {
      recoveryKey: new Uint8Array(32).fill(1),
      secretKey: new TextEncoder().encode("L1ABCDEFGHJKMNPQRSTVWXYZ0123"),
      email: "other@example.com",
      otherEmails: ["new@example.com"],
    };
    await userEvent.click(screen.getByRole("button", { name: /try again/i }));
    await waitFor(() => expect(keys).toEqual([expect.any(Uint8Array), "new"]));
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      /kit you saved for new@example\.com isn't for this account/i,
    );
  });

  it("passes the invite along to the account", async () => {
    mockRegistrationEnabled = false;
    renderPage(`${authPaths.create}?invite=abc123`);
    await toEmailStep();
    await userEvent.click(screen.getByRole("button", { name: /create account/i }));
    await saveRecoveryKey();

    await waitFor(() =>
      expect(linkAccount).toHaveBeenCalledWith("new@example.com", PASSWORD, "abc123", undefined),
    );
  });

  it("a server that can't be reached: try again, or keep the vault local only", async () => {
    linkAccount.mockImplementation(async () => {
      mockLinkError = "unreachable";
      return false;
    });
    renderPage();
    await toEmailStep();
    await userEvent.click(screen.getByRole("button", { name: /create account/i }));
    await saveRecoveryKey();

    await screen.findByText(/couldn.t reach the server/i);
    expect(screen.getByText(/key you saved still opens the vault/i)).toBeInTheDocument();
    expect(holdRedirect).not.toHaveBeenCalledWith(false);

    await userEvent.click(screen.getByRole("button", { name: /try again/i }));
    await waitFor(() => expect(linkAccount).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/save your recovery key/i)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /create local vault only/i }));
    expect(holdRedirect).toHaveBeenLastCalledWith(false);
    // Created once, whatever the retries.
    expect(createLocalVault).toHaveBeenCalledTimes(1);
    expect(finishLocalVault).toHaveBeenCalledTimes(1);
  });

  it("a closed two-factor prompt has its own message, which says what the saved key opens", async () => {
    linkAccount.mockImplementation(async () => {
      mockLinkError = "second_factor";
      return false;
    });
    renderPage();
    await toEmailStep();
    await userEvent.click(screen.getByRole("button", { name: /create account/i }));
    await saveRecoveryKey();

    expect(await screen.findByText(/two-factor code/i)).toBeInTheDocument();
    expect(screen.queryByText(/couldn't reach the server/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/once one is created/i)).not.toBeInTheDocument();
  });

  it("trying again and getting through releases the held redirect", async () => {
    linkAccount.mockImplementationOnce(async () => {
      mockLinkError = "unreachable";
      return false;
    });
    renderPage();
    await toEmailStep();
    await userEvent.click(screen.getByRole("button", { name: /create account/i }));
    await saveRecoveryKey();
    await screen.findByText(/couldn.t reach the server/i);
    expect(holdRedirect.mock.calls).toEqual([[true]]);

    await userEvent.click(screen.getByRole("button", { name: /try again/i }));
    await waitFor(() => expect(holdRedirect.mock.calls).toEqual([[true], [false]]));
    expect(screen.queryByText(/save your recovery key/i)).not.toBeInTheDocument();
  });

  it("a failed retry with a new kit: the saved key opens only this vault", async () => {
    linkAccount.mockImplementation(async () => {
      mockLinkError = "unreachable";
      mockNewKit = true;
      return false;
    });
    renderPage();
    await toEmailStep();
    await userEvent.click(screen.getByRole("button", { name: /create account/i }));
    await saveRecoveryKey();

    await screen.findByText(/couldn.t reach the server/i);
    expect(screen.getByText(/earlier recovery key still opens this vault/i)).toBeInTheDocument();
    expect(screen.queryByText(/also works for the account/i)).not.toBeInTheDocument();
  });

  it("linked with a new recovery key: says the earlier kit is void", async () => {
    linkAccount.mockImplementationOnce(async () => {
      mockLinkError = "unreachable";
      return false;
    });
    renderPage();
    await toEmailStep();
    await userEvent.click(screen.getByRole("button", { name: /create account/i }));
    await saveRecoveryKey();
    await screen.findByText(/couldn.t reach the server/i);
    expect(toast.success).not.toHaveBeenCalled();

    linkAccount.mockImplementationOnce(async () => {
      mockNote = LINK_REPLACED_KIT_NOTE;
      return true;
    });
    await userEvent.click(screen.getByRole("button", { name: /try again/i }));
    await waitFor(() => expect(holdRedirect).toHaveBeenLastCalledWith(false));
    expect(toast.success).toHaveBeenCalledWith(
      expect.stringMatching(/earlier emergency kit is void/i),
      expect.anything(),
    );
  });

  describe("linked after a failed link", () => {
    /** The first link, for new@example.com, fails; the second one, for `email`, works with `note`. */
    async function linkAgain(
      email: string,
      {
        note,
        kitSecretKey = false,
        linkedKit,
      }: { note?: string; kitSecretKey?: boolean; linkedKit?: typeof mockLinkedKit } = {},
    ) {
      linkAccount.mockImplementationOnce(async () => {
        mockLinkError = "rejected";
        return false;
      });
      renderPage();
      await toEmailStep("", { secretKey: kitSecretKey });
      await userEvent.click(screen.getByRole("button", { name: /create account/i }));
      if (kitSecretKey) {
        await screen.findByText(/save your keys/i);
        await userEvent.click(screen.getByRole("button", { name: /copy secret key/i }));
        await userEvent.click(screen.getByRole("button", { name: /copy recovery key/i }));
        await userEvent.click(screen.getByRole("button", { name: /i saved it/i }));
      } else await saveRecoveryKey();
      await screen.findByText(/belongs to another account/i);

      const field = screen.getByLabelText("Email");
      await userEvent.clear(field);
      await fill(field, email);
      if (kitSecretKey)
        await userEvent.click(screen.getByRole("checkbox", { name: /secret key/i }));
      linkAccount.mockImplementationOnce(async () => {
        mockNote = note;
        mockLinkedKit = linkedKit;
        return true;
      });
      await userEvent.click(screen.getByRole("button", { name: /try again/i }));
      await waitFor(() => expect(holdRedirect).toHaveBeenLastCalledWith(false));
      expect(linkAccount).toHaveBeenLastCalledWith(email, PASSWORD, undefined, undefined);
      return vi.mocked(toast.success).mock.calls.map(([text]) => text);
    }

    const KIT_NOTE =
      "The emergency kit you saved still names new@example.com. Its recovery key opens this account too: write other@example.com on it.";

    it("with another email: says the saved kit names the old one and still holds", async () => {
      expect(await linkAgain("Other@example.com")).toEqual([`Account created. ${KIT_NOTE}`]);
    });

    it("with the kit's email: nothing to say", async () => {
      expect(await linkAgain("New@example.com")).toEqual([]);
    });

    it("with another email over another recovery key: says both", async () => {
      expect(await linkAgain("other@example.com", { note: LINK_REPLACED_RECOVERY_NOTE })).toEqual([
        `${LINK_REPLACED_RECOVERY_NOTE} ${KIT_NOTE}`,
      ]);
    });

    it("with another email and a new kit: only says the earlier kit is void", async () => {
      expect(await linkAgain("other@example.com", { note: LINK_REPLACED_KIT_NOTE })).toEqual([
        LINK_REPLACED_KIT_NOTE,
      ]);
    });

    it("with another email, a new kit and a sign-out: leaves the void kit unmentioned", async () => {
      const note = `${LINK_REPLACED_KIT_NOTE} Any other device was signed out.`;
      expect(await linkAgain("other@example.com", { note })).toEqual([note]);
    });

    const FIRST_HOLDS =
      "The first emergency kit you saved, for new@example.com, is the one that holds.";
    const BOB_UNUSED = "The emergency kit you saved for bob@example.com isn't for this account.";
    const bobsKit = { unusedEmails: ["bob@example.com"], usedSecretKey: false };

    it("back to the kit's email after another email's kit: says which one holds", async () => {
      expect(await linkAgain("new@example.com", { linkedKit: bobsKit })).toEqual([
        `Account created. ${FIRST_HOLDS} ${BOB_UNUSED}`,
      ]);
    });

    it("back to the kit's email without its secret key: says to cross it out", async () => {
      expect(
        await linkAgain("new@example.com", { linkedKit: bobsKit, kitSecretKey: true }),
      ).toEqual([
        `Account created. ${FIRST_HOLDS} Its secret key isn't for this account: cross it out. ${BOB_UNUSED}`,
      ]);
    });

    it("a third email after another email's kit: names both kits", async () => {
      expect(await linkAgain("other@example.com", { linkedKit: bobsKit })).toEqual([
        `Account created. ${KIT_NOTE} ${BOB_UNUSED}`,
      ]);
    });

    it("with another email, without the kit's secret key: says that key isn't for it", async () => {
      expect(await linkAgain("other@example.com", { kitSecretKey: true })).toEqual([
        `Account created. ${KIT_NOTE} Its secret key isn't for this account: cross it out.`,
      ]);
    });
  });

  it("an email taken: the account's message at the email field", async () => {
    mockLinkError = "rejected";
    renderPage();
    await toEmailStep();
    expect(screen.getByText(/belongs to another account/i)).toBeInTheDocument();
  });

  it("Back keeps what was typed; once the vault exists, its password can't change", async () => {
    linkAccount.mockImplementation(async () => {
      mockLinkError = "unreachable";
      return false;
    });
    renderPage();
    await fillVault({ name: "Travel" });
    await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    await userEvent.click(screen.getByRole("button", { name: /^back$/i }));
    expect(screen.getByLabelText("Vault name")).toHaveValue("Travel");
    expect(screen.getByLabelText("Password")).toHaveValue(PASSWORD);

    await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    await userEvent.click(screen.getByRole("button", { name: /yes, sync this vault/i }));
    await userEvent.type(screen.getByLabelText("Email"), "new@example.com");
    await userEvent.click(screen.getByRole("checkbox", { name: /secret key/i }));
    await userEvent.click(screen.getByRole("button", { name: /create account/i }));
    await saveRecoveryKey();
    await screen.findByText(/couldn.t reach the server/i);

    await userEvent.click(screen.getByRole("button", { name: /^back$/i }));
    expect(screen.getByText(/sync across devices\?/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^back$/i })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /yes, sync this vault/i }));
    expect(screen.getByLabelText("Email")).toHaveValue("new@example.com");
  });

  it("leaving while the key is shown: nothing was stored, so nothing warns", async () => {
    renderPage();
    await toEmailStep();
    await userEvent.click(screen.getByRole("button", { name: /create account/i }));
    await screen.findByText(/save your recovery key/i);

    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(false);
    cleanup();
    expect(finishLocalVault).not.toHaveBeenCalled();
    expect(linkAccount).not.toHaveBeenCalled();
  });

  it("an account, but the write fails: says so, then a new key is saved before linking", async () => {
    finishLocalVault.mockImplementationOnce(async () => {
      mockCreateError = "save_failed";
      return "unsaved";
    });
    renderPage();
    await toEmailStep("", { secretKey: true });
    await userEvent.click(screen.getByRole("button", { name: /create account/i }));
    await screen.findByText(/save your keys/i);
    await userEvent.click(screen.getByRole("button", { name: /copy secret key/i }));
    await userEvent.click(screen.getByRole("button", { name: /copy recovery key/i }));
    await userEvent.click(screen.getByRole("button", { name: /i saved it/i }));

    // Both keys of that kit are void.
    await screen.findByText(/saving the vault failed.*any key you saved just now opens nothing/i);
    expect(linkAccount).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("checkbox", { name: /secret key/i }));

    await userEvent.click(screen.getByRole("button", { name: /create account/i }));
    await saveRecoveryKey();
    expect(createLocalVault).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(linkAccount).toHaveBeenCalledOnce());
  });

  it("registration closed: one step that creates the vault", async () => {
    mockRegistrationEnabled = false;
    renderPage();
    expect(screen.queryByText(/step 1 of 2/i)).not.toBeInTheDocument();
    await fillVault();
    await userEvent.click(screen.getByRole("button", { name: /^create vault$/i }));

    await saveRecoveryKey();
    expect(createLocalVault).toHaveBeenCalledWith(PASSWORD, "", { kit: undefined });
    expect(linkAccount).not.toHaveBeenCalled();
  });

  it("a private window: the note on the sync step, where an account would keep the vault", async () => {
    mockPersistent = false;
    renderPage();
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    await fillVault();
    await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));

    expect(screen.getByRole("note")).toHaveTextContent(/online account/i);
  });

  it("a private window, registration closed: the note on the only step", () => {
    mockPersistent = false;
    mockRegistrationEnabled = false;
    renderPage();
    expect(screen.getByRole("note")).toHaveTextContent(/use a normal window/i);
  });

  it("a created vault that didn't open: points to the unlock, creates no second one", async () => {
    finishLocalVault.mockImplementation(async () => {
      mockCreateError = "unlock_failed";
      return "unopened";
    });
    mockRegistrationEnabled = false;
    renderPage();
    await fillVault();
    await userEvent.click(screen.getByRole("button", { name: /^create vault$/i }));

    await saveRecoveryKey();
    expect(screen.getByRole("link", { name: /unlock it with your password/i })).toHaveAttribute(
      "href",
      authPaths.unlock,
    );
    expect(screen.queryByText(/no account was created/i)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /^create vault$/i }));
    expect(createLocalVault).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "linking a vault that didn't open: says no account was created (secret key: %s)",
    async (secretKey) => {
      finishLocalVault.mockImplementation(async () => {
        mockCreateError = "unlock_failed";
        return "unopened";
      });
      renderPage();
      await toEmailStep("", { secretKey });
      await userEvent.click(screen.getByRole("button", { name: /create account/i }));
      await screen.findByText(secretKey ? /save your keys/i : /save your recovery key/i);
      if (secretKey)
        await userEvent.click(screen.getByRole("button", { name: /copy secret key/i }));
      await userEvent.click(
        screen.getByRole("button", {
          name: secretKey ? /copy recovery key/i : /copy to clipboard/i,
        }),
      );
      await userEvent.click(screen.getByRole("button", { name: /i saved it/i }));

      const box = (await screen.findByRole("link", { name: /unlock it with your password/i }))
        .parentElement;
      expect(box).toHaveTextContent(/no account was created/i);
      expect(box).toHaveTextContent(/create it in settings after unlocking/i);
      if (secretKey) expect(box).toHaveTextContent(/secret key you saved isn.t in use/i);
      else expect(box).not.toHaveTextContent(/secret key/i);

      await userEvent.click(screen.getByRole("button", { name: /create account/i }));
      expect(createLocalVault).toHaveBeenCalledTimes(1);
      expect(linkAccount).not.toHaveBeenCalled();
    },
  );

  it("Not now, but the write fails: says so and creates again with a new key", async () => {
    finishLocalVault.mockImplementationOnce(async () => {
      mockCreateError = "save_failed";
      return "unsaved";
    });
    renderPage();
    await fillVault();
    await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    await userEvent.click(screen.getByRole("button", { name: /not now/i }));
    await saveRecoveryKey();

    await screen.findByText(/saving the vault failed/i);
    await userEvent.click(screen.getByRole("button", { name: /not now/i }));
    await saveRecoveryKey();
    expect(createLocalVault).toHaveBeenCalledTimes(2);
  });

  it("explains a failed key generation", () => {
    mockCreateError = "failed";
    renderPage();
    expect(screen.getByText(/creating the vault failed/i)).toBeInTheDocument();
  });
});
