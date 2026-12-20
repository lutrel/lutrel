// @vitest-environment jsdom
import { generateSecretKey } from "@repo/crypto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registrationErrorMessage, useRegistration } from "../src/hooks/use-register";
import { RegistrationFinishFailedError, RegistrationUnconfirmedError } from "../src/register";

const core = vi.hoisted(() => vi.fn());
vi.mock("../src/register", async (importActual) => ({
  ...(await importActual<object>()),
  registerNewUser: core,
}));
const trpc = vi.hoisted(() => ({}));
vi.mock("../src/util/trpc", () => ({ useTRPCClient: () => trpc }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const unmounts: (() => void)[] = [];
afterEach(() => {
  for (const unmount of unmounts.splice(0)) act(unmount);
  core.mockReset();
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
) {
  await act(async () => {
    await registration.current.registerNewUser(
      email,
      "pw",
      new Uint8Array(32),
      undefined,
      secretKey,
    );
  });
}

describe("useRegistration", () => {
  it("registers with the kit's secret key (ADR 0008 D4)", async () => {
    const registration = renderRegistration();
    const recoveryKey = new Uint8Array(32).fill(7);
    const secretKey = generateSecretKey();

    let done = false;
    await act(async () => {
      done = await registration.current.registerNewUser(
        "alice@example.com",
        "pw",
        recoveryKey,
        undefined,
        secretKey,
      );
    });

    expect(done).toBe(true);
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

describe("registrationErrorMessage", () => {
  it("names both keys when the kit holds a secret key", () => {
    expect(registrationErrorMessage("failed", true)).toContain("the keys you saved");
    expect(registrationErrorMessage("unconfirmed", true)).toContain("the keys you saved");
    expect(registrationErrorMessage("failed", false)).toContain("the recovery key you saved");
  });
});
