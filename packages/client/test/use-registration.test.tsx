// @vitest-environment jsdom
import { generateSecretKey } from "@repo/crypto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registrationErrorMessage, useRegistration } from "../src/hooks/use-register";
import { RegistrationFinishFailedError, RegistrationUnconfirmedError } from "../src/register";

const core = vi.hoisted(() => vi.fn());
const check = vi.hoisted(() => vi.fn());
vi.mock("../src/register", async (importActual) => ({
  ...(await importActual<object>()),
  registerNewUser: core,
  checkRegistration: check,
}));
const trpc = vi.hoisted(() => ({}));
vi.mock("../src/util/trpc", () => ({ useTRPCClient: () => trpc }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const unmounts: (() => void)[] = [];
afterEach(() => {
  for (const unmount of unmounts.splice(0)) act(unmount);
  core.mockReset();
  check.mockReset();
});

beforeEach(() => {
  check.mockResolvedValue("confirmed");
});

function renderRegistration() {
  const result = { current: undefined as unknown as ReturnType<typeof useRegistration> };
  function Probe() {
    result.current = useRegistration();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Probe)));
  unmounts.push(() => root.unmount());
  return result;
}

async function register(
  registration: ReturnType<typeof renderRegistration>,
  email: string,
  secretKey?: ReturnType<typeof generateSecretKey>,
  password = "pw",
) {
  let result: string | undefined;
  await act(async () => {
    result = await registration.current.registerNewUser(
      email,
      password,
      new Uint8Array(32),
      undefined,
      secretKey,
    );
  });
  return result;
}

describe("useRegistration", () => {
  it("registers with the kit's secret key (ADR 0008 D4)", async () => {
    const registration = renderRegistration();
    const recoveryKey = new Uint8Array(32).fill(7);
    const secretKey = generateSecretKey();

    let result: string | undefined;
    await act(async () => {
      result = await registration.current.registerNewUser(
        "alice@example.com",
        "pw",
        recoveryKey,
        undefined,
        secretKey,
      );
    });

    expect(result).toBe("done");
    expect(core).toHaveBeenCalledWith(
      trpc,
      "alice@example.com",
      "pw",
      recoveryKey,
      undefined,
      secretKey,
    );
  });

  it("says an unanswered attempt may have created the account, a refused one not", async () => {
    const registration = renderRegistration();
    core.mockRejectedValueOnce(new RegistrationFinishFailedError());
    await register(registration, "alice@example.com");
    expect(registration.current.registrationError).toBe("failed");
    expect(registration.current.mayHaveCreated("alice@example.com")).toBe(false);

    core.mockRejectedValueOnce(new RegistrationUnconfirmedError());
    await register(registration, "alice@example.com");

    expect(registration.current.registrationError).toBe("unconfirmed");
    expect(registration.current.mayHaveCreated("Alice@example.com")).toBe(true);
    expect(registration.current.mayHaveCreated("bob@example.com")).toBe(false);
  });

  it("forgets an unanswered attempt once a retry creates the account", async () => {
    const registration = renderRegistration();
    core.mockRejectedValueOnce(new RegistrationUnconfirmedError());
    await register(registration, "alice@example.com");
    expect(registration.current.mayHaveCreated("alice@example.com")).toBe(true);

    await register(registration, "alice@example.com");
    expect(registration.current.mayHaveCreated("alice@example.com")).toBe(false);

    core.mockRejectedValueOnce(new RegistrationFinishFailedError());
    await register(registration, "alice@example.com");
    expect(registration.current.registrationError).toBe("failed");
  });

  it("words the error for the kit the failed attempt sent", async () => {
    const registration = renderRegistration();
    core.mockRejectedValueOnce(new RegistrationFinishFailedError());
    await register(registration, "alice@example.com", generateSecretKey());
    expect(registration.current.registrationErrorText).toBe(
      registrationErrorMessage("failed", true),
    );

    core.mockRejectedValueOnce(new RegistrationFinishFailedError());
    await register(registration, "alice@example.com");
    expect(registration.current.registrationErrorText).toBe(
      registrationErrorMessage("failed", false),
    );
  });
});

describe("useRegistration checks the new account by signing in", () => {
  it("is done only once the sign-in opened the account with the saved keys", async () => {
    const registration = renderRegistration();
    const secretKey = generateSecretKey();
    const checked: unknown[] = [];
    check.mockImplementationOnce(async (_trpc, email, password, recovery, secret) => {
      checked.push(email, password, recovery.slice(), secret.slice());
      return "confirmed";
    });

    expect(await register(registration, "alice@example.com", secretKey)).toBe("done");
    expect(checked).toEqual(["alice@example.com", "pw", new Uint8Array(32), secretKey]);
  });

  it.each(["refused", "other_key"])("says the saved keys aren't in use: %s", async (outcome) => {
    const registration = renderRegistration();
    check.mockResolvedValueOnce(outcome);

    expect(await register(registration, "alice@example.com")).toBe("not_in_use");
    expect(registration.current.registrationErrorText).toContain("not in use");
    expect(registration.current.mayHaveCreated("alice@example.com")).toBe(false);
  });

  it("claims nothing when the check didn't complete, and keeps the kit's choice", async () => {
    const registration = renderRegistration();
    check.mockResolvedValueOnce("unchecked");

    expect(await register(registration, "alice@example.com")).toBe("unconfirmed");
    expect(registration.current.mayHaveCreated("alice@example.com")).toBe(true);
  });

  it("can't say after an unanswered attempt with another password that was refused", async () => {
    const registration = renderRegistration();
    core.mockRejectedValueOnce(new RegistrationUnconfirmedError());
    await register(registration, "alice@example.com");

    check.mockResolvedValueOnce("refused");
    expect(await register(registration, "alice@example.com", undefined, "other")).toBe(
      "unconfirmed",
    );
    check.mockResolvedValueOnce("refused");
    expect(await register(registration, "alice@example.com")).toBe("not_in_use");
  });
});

describe("registrationErrorMessage", () => {
  it("names both keys when the kit holds a secret key", () => {
    expect(registrationErrorMessage("failed", true)).toContain("the keys you saved");
    expect(registrationErrorMessage("unconfirmed", true)).toContain("the keys you saved");
    expect(registrationErrorMessage("not_in_use", true)).toContain("the keys you just saved");
    expect(registrationErrorMessage("failed", false)).toContain("the recovery key you saved");
  });
});
