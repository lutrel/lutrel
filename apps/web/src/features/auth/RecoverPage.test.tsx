import { SessionContext } from "@repo/client/src/providers/SessionProvider";
import { formatSecretKey, generateSecretKey } from "@repo/crypto";
import type { LocalProfile } from "@repo/store";
import { toBase64 } from "@repo/util";
import userEvent from "@testing-library/user-event";
import type { ContextType } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authPaths } from "@/app/route-paths";
import { renderWithProviders, screen, waitFor } from "@/test/render";
import RecoverPage from "./RecoverPage";
import { clearSignInHandoff, peekSignInHandoff } from "./sign-in-handoff";

const checkRecoveryKey = vi.fn();
const recover = vi.fn();
const recoverLocal = vi.fn();
const signInToAccount = vi.fn();
const unlockLocal = vi.fn();
const clearRecoveryError = vi.fn();
const navigate = vi.fn();
const writeText = vi.fn(async () => undefined);
const readText = vi.fn();

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

let mockRecoveryError: string | undefined;
let mockProfile: LocalProfile | null = null;
let mockBiometrics = false;
let mockNetworkOffline = false;
let mockSearch = "";
let mockStoredKey = false;
let mockKeysHeldFor: string | undefined;

const NEW_SECRET = generateSecretKey();
const STORED_SECRET = generateSecretKey();
let heldChoice: string | undefined;
const takeSecretKey = vi.fn(async (_owner: string, choice: string) => {
  const changed = heldChoice !== choice;
  heldChoice = choice;
  return { key: { new: NEW_SECRET, keep: STORED_SECRET }[choice] ?? null, changed };
});

vi.mock("@repo/client", async () => {
  const { accountProfileEntry, RECOVERY_ERROR_MESSAGES, RECOVERY_OFFLINE_NOTE } =
    await vi.importActual<typeof import("@repo/client/src/hooks/use-recovery")>(
      "@repo/client/src/hooks/use-recovery",
    );
  const { useRecoveryKeyFirst } = await vi.importActual<
    typeof import("@repo/client/src/hooks/use-recovery-key-first")
  >("@repo/client/src/hooks/use-recovery-key-first");
  const {
    useRecoverySecretKeyChoice,
    recoveryKitDescription,
    RECOVERY_SECRET_KEY_LOCKED_NOTE,
    STORED_SECRET_KEY_UNREADABLE,
  } = await vi.importActual<typeof import("@repo/client/src/hooks/use-recovery-secret-key-choice")>(
    "@repo/client/src/hooks/use-recovery-secret-key-choice",
  );
  const { SessionContext } = await vi.importActual<
    typeof import("@repo/client/src/providers/SessionProvider")
  >("@repo/client/src/providers/SessionProvider");
  const { useSecondFactorRequest } = await vi.importActual<
    typeof import("@repo/client/src/hooks/use-second-factor-request")
  >("@repo/client/src/hooks/use-second-factor-request");
  return {
    ...(await (await import("@/test/emergency-kit-mock")).emergencyKitMocks()),
    ...(await (await import("@/test/password-generator-mock")).passwordGeneratorMocks()),
    usePasswordStrength: () => null,
    profileHue: () => 200,
    accountProfileEntry,
    RECOVERY_ERROR_MESSAGES,
    RECOVERY_OFFLINE_NOTE,
    SessionContext,
    signInToAccount: (...args: unknown[]) => signInToAccount(...args),
    useSecondFactorRequest,
    useRecoveryKeyFirst,
    useRecoverySecretKeyChoice,
    recoveryKitDescription,
    RECOVERY_SECRET_KEY_LOCKED_NOTE,
    STORED_SECRET_KEY_UNREADABLE,
    useRecoverySecretKey: () => ({ take: takeSecretKey, discard: vi.fn() }),
    useStoredSecretKey: () => mockStoredKey,
    useServerHost: () => "lutrel.example",
    useLogin: () => ({ loginUser: vi.fn() }),
    useUnlock: () => ({ unlock: vi.fn(), unlockLocal, unlockByEmail: vi.fn() }),
    useRecovery: () => ({
      checkRecoveryKey,
      recover,
      recoverLocal,
      recoveryError: mockRecoveryError,
      recoveryErrorMessage:
        mockRecoveryError &&
        RECOVERY_ERROR_MESSAGES[mockRecoveryError as keyof typeof RECOVERY_ERROR_MESSAGES],
      clearRecoveryError,
      savedKeysMayHold: (email: string) => email.toLowerCase() === mockKeysHeldFor,
    }),
    useStore: () => ({
      loaded: true,
      profile: mockProfile,
      profiles: mockProfile ? [mockProfile] : [],
      active: mockProfile && { entry: { name: "Home vault" }, profile: mockProfile },
      biometricKeyMaterial: mockBiometrics ? {} : null,
      current: () => null,
    }),
  };
});

vi.mock("wouter", async () => {
  const actual = await vi.importActual<typeof import("wouter")>("wouter");
  return {
    ...actual,
    useLocation: () => ["/", navigate],
    useSearchParams: () => [new URLSearchParams(mockSearch)],
  };
});

function renderPage() {
  const session = { networkOffline: mockNetworkOffline } as ContextType<typeof SessionContext>;
  return renderWithProviders(
    <SessionContext.Provider value={session}>
      <RecoverPage />
    </SessionContext.Provider>,
  );
}

const LOCAL: LocalProfile = { profileId: "p-local", mode: "local", email: null, userId: null };
const ALICE: LocalProfile = {
  profileId: "p-alice",
  mode: "linked",
  email: "alice@example.com",
  userId: "u-alice",
};

Object.defineProperty(globalThis.navigator, "clipboard", {
  configurable: true,
  value: { writeText, readText },
});

function keyGroups() {
  return screen.getAllByRole("textbox", { name: /group \d of 4/i }) as HTMLInputElement[];
}

async function enterKey() {
  await userEvent.click(keyGroups()[0] as HTMLElement);
  await userEvent.paste(KEY);
  await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
}

async function choosePassword({ confirm = "a new password" } = {}) {
  await userEvent.type(await screen.findByLabelText("New password"), "a new password");
  await userEvent.type(screen.getByLabelText("Confirm new password"), confirm);
  await userEvent.click(screen.getByRole("button", { name: /^reset password$/i }));
}

async function saveNewKey() {
  await screen.findByRole("button", { name: /i saved it/i });
  const copySecretKey = screen.queryByRole("button", { name: /copy secret key/i });
  if (copySecretKey) {
    await userEvent.click(copySecretKey);
    await userEvent.click(screen.getByRole("button", { name: /copy recovery key/i }));
  } else {
    await userEvent.click(screen.getByRole("button", { name: /copy to clipboard/i }));
  }
  await userEvent.click(screen.getByRole("button", { name: /i saved it/i }));
}

beforeEach(() => {
  recover.mockReset().mockResolvedValue(false);
  recoverLocal.mockReset().mockResolvedValue(false);
  signInToAccount.mockReset();
  unlockLocal.mockReset();
  navigate.mockReset();
  checkRecoveryKey.mockResolvedValue(true);
  mockRecoveryError = undefined;
  mockProfile = null;
  mockBiometrics = false;
  mockNetworkOffline = false;
  mockSearch = "";
  mockStoredKey = false;
  mockKeysHeldFor = undefined;
  heldChoice = undefined;
  takeSecretKey.mockClear();
  clearSignInHandoff();
});

describe("RecoverPage from the account login", () => {
  it("checks the key, then resets with email, key and new password", async () => {
    recover.mockResolvedValue(undefined);
    renderPage();
    await userEvent.type(screen.getByLabelText("Email"), "alice@example.com");
    await enterKey();

    expect(checkRecoveryKey).toHaveBeenCalledWith(KEY, "alice@example.com");
    expect(await screen.findByText("Choose a new password")).toBeInTheDocument();
    expect(screen.getByText(/signed out on all your devices/i)).toBeInTheDocument();
    await choosePassword();
    await saveNewKey();

    await waitFor(() => {
      expect(recover).toHaveBeenCalledWith(
        "alice@example.com",
        KEY,
        "a new password",
        expect.any(Uint8Array),
        NEW_SECRET,
      );
    });
  });

  it("takes the email typed on the login form, still editable", async () => {
    window.history.replaceState({ email: "bob@example.com" }, "");
    renderPage();
    window.history.replaceState(null, "");

    const email = screen.getByLabelText("Email");
    expect(email).toHaveValue("bob@example.com");
    await userEvent.clear(email);
    await userEvent.type(email, "alice@example.com");
    expect(email).toHaveValue("alice@example.com");
  });

  it("generates a passphrase into both new password fields", async () => {
    recover.mockResolvedValue(undefined);
    renderPage();
    await userEvent.type(screen.getByLabelText("Email"), "alice@example.com");
    await enterKey();

    await userEvent.click(await screen.findByRole("button", { name: "Generate" }));
    expect(await screen.findByText(/keep it with your emergency kit/)).toBeInTheDocument();
    const use = screen.getByRole("button", { name: "Use" });
    await waitFor(() => expect(use).toBeEnabled());
    await userEvent.click(use);

    const password = (screen.getByLabelText("New password") as HTMLInputElement).value;
    // Four words joined by "-"; a few EFF words contain a hyphen themselves ("felt-tip", "t-shirt").
    expect(password).toMatch(/^[a-z]+(-[a-z]+){3,7}$/);
    expect(screen.getByLabelText("Confirm new password")).toHaveValue(password);
    await userEvent.click(screen.getByRole("button", { name: /^reset password$/i }));
    await saveNewKey();
    await waitFor(() => {
      expect(recover).toHaveBeenCalledWith(
        "alice@example.com",
        KEY,
        password,
        expect.any(Uint8Array),
        NEW_SECRET,
      );
    });
  });

  it("spreads a pasted key over the four groups", async () => {
    renderPage();
    await userEvent.click(keyGroups()[0] as HTMLElement);
    await userEvent.paste(`${KEY.slice(0, 22)}  ${KEY.slice(22)}`);

    expect(keyGroups().map((input) => input.value)).toEqual([
      KEY.slice(0, 11),
      KEY.slice(11, 22),
      KEY.slice(22, 33),
      KEY.slice(33),
    ]);
  });

  it("fills the key from the clipboard", async () => {
    readText.mockResolvedValue(`${KEY}\n`);
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: /^paste$/i }));

    await waitFor(() => expect(keyGroups()[3]?.value).toBe(KEY.slice(33)));
  });

  it("stays on the key step when the key isn't one", async () => {
    checkRecoveryKey.mockResolvedValue(false);
    renderPage();
    await userEvent.type(screen.getByLabelText("Email"), "alice@example.com");
    await enterKey();

    expect(checkRecoveryKey).toHaveBeenCalled();
    expect(screen.queryByLabelText("New password")).toBeNull();
  });

  it("blocks the reset when the passwords don't match", async () => {
    renderPage();
    await userEvent.type(screen.getByLabelText("Email"), "alice@example.com");
    await enterKey();
    await choosePassword({ confirm: "something else" });

    expect(await screen.findByText(/passwords do not match/i)).toBeInTheDocument();
    expect(recover).not.toHaveBeenCalled();
  });

  it("has the new key saved before the reset, which gets that very key", async () => {
    let sent = "";
    recover.mockImplementation(async (_email, _key, _password, newKey: Uint8Array) => {
      sent = toBase64(newKey);
      return true;
    });
    signInToAccount.mockResolvedValue(true);
    renderPage();
    await userEvent.type(screen.getByLabelText("Email"), "alice@example.com");
    await enterKey();
    await choosePassword();

    await screen.findByText(/save these keys before/i);
    const shown = document.querySelectorAll("code")[1]?.textContent;
    expect(recover).not.toHaveBeenCalled();
    await saveNewKey();

    await waitFor(() => {
      expect(signInToAccount).toHaveBeenCalledWith(
        expect.objectContaining({ profiles: [] }),
        "alice@example.com",
        "a new password",
        expect.any(Function),
        undefined,
        NEW_SECRET,
      );
    });
    expect(sent).toBe(shown);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("retries with the key already saved: an unanswered attempt may have taken it", async () => {
    const sent: string[] = [];
    recover.mockImplementation(async (_email, _key, _password, newKey: Uint8Array) => {
      sent.push(toBase64(newKey));
      return false;
    });
    renderPage();
    await userEvent.type(screen.getByLabelText("Email"), "alice@example.com");
    await enterKey();
    await choosePassword();
    await saveNewKey();
    await userEvent.click(await screen.findByRole("button", { name: /^reset password$/i }));

    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toBe(sent[0]);
    expect(screen.queryByText(/save your recovery key/i)).not.toBeInTheDocument();
    expect(signInToAccount).not.toHaveBeenCalled();
  });

  it("goes to the account login when signing in after the reset fails", async () => {
    recover.mockResolvedValue(true);
    signInToAccount.mockResolvedValue(false);
    renderPage();
    await userEvent.type(screen.getByLabelText("Email"), "alice@example.com");
    await enterKey();
    await choosePassword();
    await saveNewKey();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith(authPaths.accountLogin));
  });

  it("goes back to the account login", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: /^back$/i }));
    expect(navigate).toHaveBeenCalledWith(authPaths.accountLogin);
  });

  it("explains an invalid key on the key step, until the key is edited", async () => {
    mockRecoveryError = "invalid_key";
    renderPage();
    expect(screen.getByText(/doesn't look like a recovery key/i)).toBeInTheDocument();

    await userEvent.type(keyGroups()[0] as HTMLElement, "A");
    expect(clearRecoveryError).toHaveBeenCalled();
  });

  it("points a refused reset back to the key", async () => {
    mockRecoveryError = "failed";
    renderPage();
    await userEvent.type(screen.getByLabelText("Email"), "alice@example.com");
    await enterKey();

    expect(await screen.findByText("Check this recovery key")).toBeInTheDocument();
    expect(screen.getByText(/check the email and recovery key/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /check the key/i }));
    expect(screen.getByText("Reset your password")).toBeInTheDocument();
  });

  it("explains the throttle on the password step", async () => {
    mockRecoveryError = "throttled";
    renderPage();
    await userEvent.type(screen.getByLabelText("Email"), "alice@example.com");
    await enterKey();

    expect(await screen.findByText(/too many attempts/i)).toBeInTheDocument();
  });

  it("promises no offline reset for an account that isn't on this device", async () => {
    mockNetworkOffline = true;
    renderPage();
    await userEvent.type(screen.getByLabelText("Email"), "carol@example.com");
    expect(screen.queryByText(/switches to it once you're online/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^continue$/i })).toBeEnabled();
  });
});

describe("RecoverPage from an account's unlock card", () => {
  beforeEach(() => {
    mockProfile = ALICE;
    mockSearch = "vault=active";
  });

  it("says offline that the account switches to the new password once online", () => {
    mockNetworkOffline = true;
    renderPage();
    expect(screen.getByText(/switches to it once you're online/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^continue$/i })).toBeEnabled();
  });

  it("takes the email from the profile", async () => {
    recover.mockResolvedValue(undefined);
    renderPage();

    expect(screen.queryByLabelText("Email")).toBeNull();
    expect(screen.getByText("alice@example.com")).toBeInTheDocument();
    await enterKey();
    await choosePassword();
    await saveNewKey();

    await waitFor(() => {
      expect(recover).toHaveBeenCalledWith(
        "alice@example.com",
        KEY,
        "a new password",
        expect.any(Uint8Array),
        NEW_SECRET,
      );
    });
  });

  it("signs in to the account although another profile became active", async () => {
    recover.mockImplementation(async () => {
      // The reset removed the stale profile: a local vault is the active one now.
      mockProfile = LOCAL;
      return true;
    });
    signInToAccount.mockResolvedValue(true);
    renderPage();
    await enterKey();
    await choosePassword();
    await saveNewKey();

    await waitFor(() => {
      expect(signInToAccount).toHaveBeenCalledWith(
        // The profiles as the reset left them, not as they were when it was sent.
        expect.objectContaining({ profiles: [LOCAL] }),
        "alice@example.com",
        "a new password",
        expect.any(Function),
        undefined,
        NEW_SECRET,
      );
    });
    expect(unlockLocal).not.toHaveBeenCalled();
  });

  it("goes back to the unlock", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: /^back$/i }));
    expect(navigate).toHaveBeenCalledWith(authPaths.unlock);
  });
});

describe("RecoverPage secret key (ADR 0008 D7)", () => {
  async function toPasswordStep() {
    renderPage();
    if (!mockProfile) await userEvent.type(screen.getByLabelText("Email"), "alice@example.com");
    await enterKey();
    await screen.findByLabelText("New password");
  }

  it("offers a new key or none, a new one preselected, and puts the new one in the kit", async () => {
    recover.mockResolvedValue(true);
    signInToAccount.mockResolvedValue(true);
    await toPasswordStep();

    expect(screen.queryByRole("radio", { name: /keep this device's/i })).toBeNull();
    expect(screen.getByRole("radio", { name: /new secret key/i })).toBeChecked();
    expect(screen.getByRole("radio", { name: /no secret key/i })).not.toBeChecked();
    await choosePassword();

    expect(await screen.findByText(formatSecretKey(NEW_SECRET))).toBeInTheDocument();
    expect(recover).not.toHaveBeenCalled();
    await saveNewKey();
    await waitFor(() => expect(recover).toHaveBeenCalled());
    expect(recover.mock.calls[0]?.[4]).toBe(NEW_SECRET);
  });

  it("preselects keeping the key this device stores, and hands it to the sign-in", async () => {
    mockProfile = ALICE;
    mockSearch = "vault=active";
    mockStoredKey = true;
    recover.mockResolvedValue(true);
    signInToAccount.mockResolvedValue(true);
    await toPasswordStep();

    expect(screen.getByRole("radio", { name: /keep this device's secret key/i })).toBeChecked();
    await choosePassword();
    await saveNewKey();

    await waitFor(() => expect(signInToAccount).toHaveBeenCalled());
    expect(takeSecretKey).toHaveBeenCalledWith("alice@example.com", "keep");
    expect(recover.mock.calls[0]?.[4]).toBe(STORED_SECRET);
    expect(signInToAccount.mock.calls[0]?.[5]).toBe(STORED_SECRET);
  });

  it("resets without a key when none is chosen, the kit holding the recovery key alone", async () => {
    recover.mockResolvedValue(true);
    signInToAccount.mockResolvedValue(true);
    await toPasswordStep();

    await userEvent.click(screen.getByRole("radio", { name: /no secret key/i }));
    await choosePassword();
    expect(await screen.findByText("Save your recovery key")).toBeInTheDocument();
    await saveNewKey();

    await waitFor(() => expect(signInToAccount).toHaveBeenCalled());
    expect(recover.mock.calls[0]?.[4]).toBeNull();
    expect(signInToAccount.mock.calls[0]?.[5]).toBeNull();
  });

  it("hands the email and key to the account login it falls back to, not in the URL", async () => {
    recover.mockResolvedValue(true);
    signInToAccount.mockResolvedValue(false);
    await toPasswordStep();
    await choosePassword();
    await saveNewKey();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith(authPaths.accountLogin));
    expect(peekSignInHandoff()).toEqual({
      email: "alice@example.com",
      secretKey: formatSecretKey(NEW_SECRET),
    });
  });

  it("shows a new kit when the choice changed since the last one was saved", async () => {
    recover.mockResolvedValue(false);
    await toPasswordStep();
    await choosePassword();
    await saveNewKey();
    await waitFor(() => expect(recover).toHaveBeenCalledOnce());

    await userEvent.click(screen.getByRole("radio", { name: /no secret key/i }));
    await userEvent.click(screen.getByRole("button", { name: /^reset password$/i }));

    expect(await screen.findByText("Save your recovery key")).toBeInTheDocument();
    expect(recover).toHaveBeenCalledOnce();
  });

  it.each(["unconfirmed", "not_stored"])(
    "keeps the choice and the kit after an attempt that ended %s, a later throttle too",
    async (error) => {
      const sent: string[] = [];
      recover.mockImplementation(async (email: string, _key, _password, newKey: Uint8Array) => {
        sent.push(toBase64(newKey));
        mockKeysHeldFor = email.toLowerCase();
        mockRecoveryError = sent.length === 1 ? error : "throttled";
        return false;
      });
      await toPasswordStep();
      await choosePassword();
      await saveNewKey();
      await waitFor(() => expect(recover).toHaveBeenCalledOnce());

      const none = screen.getByRole("radio", { name: /no secret key/i });
      expect(none).toBeDisabled();
      await userEvent.click(none);
      expect(screen.getByRole("radio", { name: /new secret key/i })).toBeChecked();
      for (const retry of [2, 3]) {
        await userEvent.click(screen.getByRole("button", { name: /^reset password$/i }));
        await waitFor(() => expect(sent).toHaveLength(retry));
      }

      expect(screen.queryByText(/save these keys before/i)).toBeNull();
      expect(new Set(sent).size).toBe(1);
      expect(recover.mock.calls.map((call) => call[4])).toEqual(Array(3).fill(NEW_SECRET));
      expect(screen.getByRole("radio", { name: /no secret key/i })).toBeDisabled();
      await userEvent.click(screen.getByRole("button", { name: /^change$/i }));
      expect(await screen.findByLabelText("Email")).toHaveAttribute("readonly");
    },
  );
});

describe("RecoverPage local vault", () => {
  beforeEach(() => {
    mockProfile = LOCAL;
    mockSearch = "vault=active";
  });

  it("asks for no email, recovers on the device, offline too, and unlocks", async () => {
    mockNetworkOffline = true;
    mockBiometrics = true;
    recoverLocal.mockResolvedValue(true);
    unlockLocal.mockResolvedValue(true);
    renderPage();

    expect(screen.queryByLabelText("Email")).toBeNull();
    expect(screen.getByText("Home vault")).toBeInTheDocument();
    expect(screen.queryByText(/switches to it once you're online/i)).not.toBeInTheDocument();
    await enterKey();

    expect(checkRecoveryKey).toHaveBeenCalledWith(KEY, undefined);
    expect(await screen.findByText("Recovery key accepted")).toBeInTheDocument();
    expect(screen.getByText(/biometric unlock is switched off/i)).toBeInTheDocument();
    expect(screen.queryByText(/signed out on all/i)).not.toBeInTheDocument();
    await choosePassword();

    expect(await screen.findByText(/never leaves this device\./i)).toBeInTheDocument();
    expect(recoverLocal).not.toHaveBeenCalled();
    await saveNewKey();
    await waitFor(() => {
      expect(recoverLocal).toHaveBeenCalledWith(KEY, "a new password", expect.any(Uint8Array));
    });
    expect(recover).not.toHaveBeenCalled();

    await waitFor(() => {
      expect(unlockLocal).toHaveBeenCalledWith("a new password", expect.any(Function));
    });
    expect(signInToAccount).not.toHaveBeenCalled();
  });

  it("doesn't blame the key, already checked, for a failed reset", async () => {
    mockRecoveryError = "failed";
    renderPage();
    await enterKey();

    expect(await screen.findByText("Recovery key accepted")).toBeInTheDocument();
    expect(screen.getByText(/recovery failed/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /check the key/i })).toBeNull();
  });

  it("explains the wrong_key error", () => {
    mockRecoveryError = "wrong_key";
    renderPage();
    expect(screen.getByText(/doesn't open this vault/i)).toBeInTheDocument();
  });
});
