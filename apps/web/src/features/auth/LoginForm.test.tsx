import { encodeSetupCode } from "@repo/client/src/account/setup-code";
import { formatSecretKey, generateSecretKey } from "@repo/crypto";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authPaths } from "@/app/route-paths";
import { fill, renderWithProviders, screen } from "@/test/render";
import LoginForm from "./LoginForm";

const credentialsError = { title: "That didn't work.", detail: "Check your email and password." };

let stored: boolean | undefined = false;

vi.mock("@repo/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@repo/client")>()),
  useAppConfig: () => ({ registrationEnabled: true, isLoading: false }),
  useStoredSecretKey: () => stored,
}));

beforeEach(() => {
  stored = false;
});

/** Submits the form; resolves what it sent as the secret key (copied: the form wipes it). */
async function submitted(fill: () => Promise<void> = async () => {}) {
  const sent: unknown[] = [];
  const onSubmit = vi.fn(async (values: { secretKey?: Uint8Array | null }) => {
    sent.push(values.secretKey && Array.from(values.secretKey));
  });
  renderWithProviders(<LoginForm onSubmit={onSubmit} loading={false} />);
  await userEvent.type(screen.getByLabelText("Email"), "user@example.com");
  await userEvent.type(screen.getByLabelText("Password"), "hunter2hunter2");
  await fill();
  await userEvent.click(screen.getByRole("button", { name: /^log in$/i }));
  return sent;
}

const keyInput = () => screen.getByLabelText("Secret key") as HTMLInputElement;

describe("LoginForm and a setup code (ADR 0008 D5)", () => {
  const secretKey = generateSecretKey();
  const code = encodeSetupCode("alice@example.com", secretKey);

  it.each(["Secret key", "Email"])(
    "fills email and key from a code pasted into %s",
    async (name) => {
      const onSubmit = vi.fn(async (values: { email: string; secretKey?: Uint8Array | null }) => {
        expect(values.email).toBe("alice@example.com");
        expect(values.secretKey && Array.from(values.secretKey)).toEqual(Array.from(secretKey));
      });
      renderWithProviders(<LoginForm onSubmit={onSubmit} loading={false} />);

      await fill(screen.getByLabelText(name), code);

      expect(screen.getByLabelText("Email")).toHaveValue("alice@example.com");
      expect(keyInput().value).toBe(formatSecretKey(secretKey));
      await userEvent.type(screen.getByLabelText("Password"), "hunter2hunter2");
      await userEvent.click(screen.getByRole("button", { name: /^log in$/i }));
      expect(onSubmit).toHaveBeenCalledOnce();
    },
  );
});

describe("LoginForm after a recovery (ADR 0008 D7)", () => {
  it("opens with the email and the key the recovery handed over", async () => {
    const secretKey = generateSecretKey();
    const onSubmit = vi.fn(async (values: { secretKey?: Uint8Array | null }) => {
      expect(values.secretKey && Array.from(values.secretKey)).toEqual(Array.from(secretKey));
    });
    renderWithProviders(
      <LoginForm
        onSubmit={onSubmit}
        loading={false}
        initial={{ email: "user@example.com", secretKey: formatSecretKey(secretKey) }}
      />,
    );

    expect(screen.getByLabelText("Email")).toHaveValue("user@example.com");
    expect(keyInput().value).toBe(formatSecretKey(secretKey));
    await userEvent.type(screen.getByLabelText("Password"), "hunter2hunter2");
    await userEvent.click(screen.getByRole("button", { name: /^log in$/i }));
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it("opens without a key when the recovery chose none, though the device stores one", () => {
    stored = true;
    renderWithProviders(
      <LoginForm
        onSubmit={vi.fn()}
        loading={false}
        initial={{ email: "user@example.com", secretKey: null }}
      />,
    );

    expect(screen.getByText("Signing in without a secret key.")).toBeInTheDocument();
  });
});

describe("LoginForm", () => {
  it("submits with form values on happy path", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    renderWithProviders(<LoginForm onSubmit={onSubmit} loading={false} />);

    await userEvent.type(screen.getByLabelText("Email"), "user@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "hunter2hunter2");
    await userEvent.click(screen.getByRole("button", { name: /^log in$/i }));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith({
      email: "user@example.com",
      password: "hunter2hunter2",
      secretKey: null,
    });
  });

  it("sends the typed secret key as its bytes", async () => {
    const secretKey = generateSecretKey();
    const sent = await submitted(() => userEvent.type(keyInput(), formatSecretKey(secretKey)));
    expect(sent).toEqual([Array.from(secretKey)]);
  });

  it.each([
    ["a typo", "L1-00000-00000-00000-00000-00000-01", /not a valid secret key/],
    ["a recovery key", `${"A".repeat(43)}=`, /your recovery key/],
  ])("sends nothing for %s", async (_, input, message) => {
    const sent = await submitted(() => userEvent.type(keyInput(), input));
    expect(sent).toEqual([]);
    expect(screen.getByText(message)).toBeInTheDocument();
  });

  it("shows a stored key masked and leaves it to the sign-in", async () => {
    stored = true;
    const sent = await submitted(async () => {
      expect(keyInput().readOnly).toBe(true);
      expect(keyInput().value).toContain("•••••");
      expect(screen.getByText("Stored secret key")).toBeInTheDocument();
    });
    expect(sent).toEqual([undefined]);
  });

  it("takes another key in place of the stored one", async () => {
    stored = true;
    const secretKey = generateSecretKey();
    const sent = await submitted(async () => {
      await userEvent.click(screen.getByRole("button", { name: "Type another" }));
      await userEvent.type(keyInput(), formatSecretKey(secretKey));
    });
    expect(sent).toEqual([Array.from(secretKey)]);
  });

  it("signs in without the stored key when asked to", async () => {
    stored = true;
    const sent = await submitted(() =>
      userEvent.click(screen.getByRole("button", { name: "Sign in without a secret key" })),
    );
    expect(sent).toEqual([null]);
  });

  it("renders the error without leaking the password to the DOM", async () => {
    const password = "supersecret123";
    const { container } = renderWithProviders(
      <LoginForm onSubmit={vi.fn()} error={credentialsError} loading={false} />,
    );
    await userEvent.type(screen.getByLabelText("Password"), password);

    expect(screen.getByText(/check your email and password/i)).toBeInTheDocument();

    const passwordInput = screen.getByLabelText("Password") as HTMLInputElement;
    expect(passwordInput.value).toBe(password);
    expect(container.innerHTML).not.toContain(`>${password}<`);
  });

  it("renders a warning in place of an error", () => {
    renderWithProviders(
      <LoginForm
        onSubmit={vi.fn()}
        error={{ title: "Too many login attempts.", detail: "Wait.", warning: true }}
        loading={false}
      />,
    );
    expect(screen.getByText(/too many login attempts/i)).toBeInTheDocument();
  });

  it("offers to try again after the server couldn't be reached", () => {
    renderWithProviders(<LoginForm onSubmit={vi.fn()} loading={false} retry />);
    expect(screen.getByRole("button", { name: /^try again$/i })).toBeInTheDocument();
  });

  it("password input has type=password and autocomplete=current-password", () => {
    renderWithProviders(<LoginForm onSubmit={vi.fn()} loading={false} />);

    const pw = screen.getByLabelText("Password") as HTMLInputElement;
    expect(pw.type).toBe("password");
    expect(pw.autocomplete).toBe("current-password");
  });

  it("email input has autocomplete=username", () => {
    renderWithProviders(<LoginForm onSubmit={vi.fn()} loading={false} />);

    const email = screen.getByLabelText("Email") as HTMLInputElement;
    expect(email.autocomplete).toBe("username");
  });

  it("disables submit button while loading", () => {
    renderWithProviders(<LoginForm onSubmit={vi.fn()} loading={true} />);
    expect(screen.getByRole("button", { name: /^log in/i })).toBeDisabled();
  });

  it("locks the fields while loading and restores focus afterwards", async () => {
    const props = { onSubmit: vi.fn() };
    const { rerender } = renderWithProviders(<LoginForm {...props} loading={false} />);
    const pw = screen.getByLabelText("Password");
    await userEvent.click(pw);

    rerender(<LoginForm {...props} loading />);
    expect(pw).toBeDisabled();
    expect(screen.getByLabelText("Email")).toBeDisabled();
    // Browsers drop focus from a control once it's disabled; jsdom doesn't.
    pw.blur();

    rerender(<LoginForm {...props} loading={false} />);
    expect(pw).toBeEnabled();
    expect(pw).toHaveFocus();
  });

  it("reports user edits", async () => {
    const onEdit = vi.fn();
    renderWithProviders(
      <LoginForm onSubmit={vi.fn()} error={credentialsError} loading={false} onEdit={onEdit} />,
    );
    expect(onEdit).not.toHaveBeenCalled();

    await userEvent.type(screen.getByLabelText("Password"), "x");
    expect(onEdit).toHaveBeenCalled();
  });

  it("carries the typed email to Forgot password? in history state, not the URL", async () => {
    renderWithProviders(<LoginForm onSubmit={vi.fn()} loading={false} />);

    await userEvent.type(screen.getByLabelText("Email"), "user@example.com");
    await userEvent.click(screen.getByRole("link", { name: "Forgot password?" }));

    expect(window.location.pathname).toBe(authPaths.recover);
    expect(window.location.search).toBe("");
    expect(window.history.state).toEqual({ email: "user@example.com" });
    window.history.replaceState(null, "", "/");
  });
});
