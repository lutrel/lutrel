// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { useRegistrationKit } from "../src/hooks/use-registration-kit";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const unmounts: (() => void)[] = [];
afterEach(() => {
  for (const unmount of unmounts.splice(0)) act(unmount);
});

function renderKit() {
  const result = { current: undefined as unknown as ReturnType<typeof useRegistrationKit> };
  function Probe() {
    result.current = useRegistrationKit();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Probe)));
  unmounts.push(() => root.unmount());
  return result;
}

type Kit = ReturnType<typeof renderKit>;
type Commit = { recoveryKey: Uint8Array; secretKey: Uint8Array | null };

/** One attempt, its kit saved when shown: what was shown and what the commit got, copied. */
function attempt(kit: Kit, owner: string, withSecretKey: boolean, keepHeld = false) {
  const commits: Commit[] = [];
  let shown = false;
  act(() => {
    shown = kit.current.withSavedKit(owner, withSecretKey, keepHeld, (recoveryKey, secretKey) =>
      commits.push({ recoveryKey: recoveryKey.slice(), secretKey: secretKey?.slice() ?? null }),
    );
  });
  const shownKit = {
    recoveryKey: kit.current.recoveryKey?.slice() ?? null,
    secretKey: kit.current.secretKey?.slice() ?? null,
  };
  expect(commits).toHaveLength(shown ? 0 : 1);
  if (shown) act(() => kit.current.onSaved());
  expect(commits).toHaveLength(1);
  return { shown, shownKit, commit: commits[0] as Commit };
}

describe("useRegistrationKit (ADR 0008 D4, rule 2)", () => {
  it("shows a new secret key with the recovery key and commits only once the kit is saved", () => {
    const kit = renderKit();

    const { shown, shownKit, commit } = attempt(kit, "alice@example.com", true);

    expect(shown).toBe(true);
    expect(commit.secretKey).not.toBeNull();
    expect(shownKit.secretKey).toEqual(commit.secretKey);
    expect(shownKit.recoveryKey).toEqual(commit.recoveryKey);
    expect(kit.current.secretKey).toBeNull();
    expect(kit.current.heldChoice("Alice@Example.com")).toBe(true);
  });

  it("holds no secret key when skipped", () => {
    const kit = renderKit();

    const { shownKit, commit } = attempt(kit, "alice@example.com", false);

    expect(shownKit.secretKey).toBeNull();
    expect(commit.secretKey).toBeNull();
    expect(kit.current.heldChoice("alice@example.com")).toBe(false);
  });

  it("reuses the saved kit for a retry with the same account and choice", () => {
    const kit = renderKit();
    const first = attempt(kit, "alice@example.com", true);

    const retry = attempt(kit, "ALICE@example.com", true);

    expect(retry.shown).toBe(false);
    expect(retry.commit).toEqual(first.commit);
  });

  it("draws a new kit when the choice or the account changes", () => {
    const kit = renderKit();
    const first = attempt(kit, "alice@example.com", true);

    const skipped = attempt(kit, "alice@example.com", false);
    const again = attempt(kit, "alice@example.com", true);
    const other = attempt(kit, "bob@example.com", true);

    expect(skipped.shown).toBe(true);
    expect(skipped.commit.recoveryKey).not.toEqual(first.commit.recoveryKey);
    expect(again.shown).toBe(true);
    expect(again.commit.secretKey).not.toEqual(first.commit.secretKey);
    expect(other.shown).toBe(true);
    expect(other.commit.secretKey).not.toEqual(again.commit.secretKey);
  });

  it("keeps the held kit whatever the choice while an attempt may have committed it", () => {
    const kit = renderKit();
    const first = attempt(kit, "alice@example.com", true);

    const retry = attempt(kit, "alice@example.com", false, true);

    expect(retry.shown).toBe(false);
    expect(retry.commit).toEqual(first.commit);
  });

  it("wipes the held secret key on discard", () => {
    const kit = renderKit();
    act(() => {
      kit.current.withSavedKit("alice@example.com", true, false, () => {});
    });
    const held = kit.current.secretKey;
    act(() => kit.current.discard());

    expect(held?.every((b) => b === 0)).toBe(true);
    expect(kit.current.secretKey).toBeNull();
    expect(kit.current.heldChoice("alice@example.com")).toBeUndefined();
  });
});
