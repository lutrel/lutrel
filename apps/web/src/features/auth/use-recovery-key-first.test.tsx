import { useRecoveryKeyFirst } from "@repo/client/src/hooks/use-recovery-key-first";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

describe("useRecoveryKeyFirst", () => {
  it("reuses the saved key on a retry that only spells the email differently", () => {
    const { result } = renderHook(() => useRecoveryKeyFirst());
    const commit = vi.fn<(key: Uint8Array) => void>();

    act(() => void result.current.withSavedKey("alice@example.com", commit));
    act(() => result.current.onSaved());
    let showAgain = true;
    act(() => {
      showAgain = result.current.withSavedKey("Alice@Example.com", commit);
    });

    expect(showAgain).toBe(false);
    expect(commit).toHaveBeenCalledTimes(2);
    expect(commit.mock.calls[1]![0]).toBe(commit.mock.calls[0]![0]);
  });
});
