import {
  recoveryKitDescription,
  useRecoverySecretKeyChoice,
} from "@repo/client/src/hooks/use-recovery-secret-key-choice";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

const ALICE = "alice@example.com";

function renderChoice({ stored = false, mayHold = (_email: string): boolean => false } = {}) {
  return renderHook(({ email, stored }) => useRecoverySecretKeyChoice(email, stored, mayHold), {
    initialProps: { email: ALICE, stored },
  });
}

const values = (options: { value: string }[]) => options.map((option) => option.value);

describe("useRecoverySecretKeyChoice (ADR 0008 D7)", () => {
  it("offers new or none, and keeping first when the device stores a key", () => {
    const { result, rerender } = renderChoice();
    expect(values(result.current.options)).toEqual(["new", "none"]);
    expect(result.current.choice).toBe("new");

    rerender({ email: ALICE, stored: true });
    expect(values(result.current.options)).toEqual(["keep", "new", "none"]);
    expect(result.current.choice).toBe("keep");
  });

  it("forgets a pick when the email changes", () => {
    const { result, rerender } = renderChoice();
    act(() => result.current.choose("none"));
    expect(result.current.choice).toBe("none");

    rerender({ email: "bob@example.com", stored: false });
    expect(result.current.choice).toBe("new");
  });

  it("locks the attempted choice once its keys may hold, until reset", () => {
    let held = false;
    const { result, rerender } = renderChoice({ mayHold: () => held });
    act(() => result.current.choose("none"));
    act(() => result.current.markAttempted("Alice@Example.com"));
    expect(result.current.locked).toBe(false);

    held = true;
    rerender({ email: ALICE, stored: false });
    act(() => result.current.choose("new"));
    expect(result.current).toMatchObject({ choice: "none", locked: true, accountLocked: true });

    act(() => result.current.reset());
    expect(result.current).toMatchObject({ choice: "new", locked: false, accountLocked: false });
  });

  it("names both keys only when the kit holds both", () => {
    expect(recoveryKitDescription(false, true)).toMatch(/save these keys/i);
    expect(recoveryKitDescription(false, false)).toMatch(/never sent to the server/i);
    expect(recoveryKitDescription(true, false)).toMatch(/never leaves this device/i);
  });
});
