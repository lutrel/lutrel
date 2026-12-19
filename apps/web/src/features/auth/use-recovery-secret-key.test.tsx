import {
  defaultRecoverySecretKeyChoice,
  useRecoverySecretKey,
} from "@repo/client/src/hooks/use-recovery-secret-key";
import { formatSecretKey, generateSecretKey } from "@repo/crypto";
import type { LocalProfile } from "@repo/store";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeStore, profileEntry } from "@/test/fake-store";

const store = createFakeStore();
vi.mock("@repo/client/src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store,
}));

const ALICE: LocalProfile = {
  profileId: "p-alice",
  mode: "linked",
  email: "alice@example.com",
  userId: "u-alice",
};

beforeEach(() => {
  Object.assign(store, { profiles: [profileEntry(ALICE)], profile: ALICE });
});
afterEach(() => store.secretKeys.clear());

describe("useRecoverySecretKey (ADR 0008 D7)", () => {
  it("preselects the device's key when it stores one, else a new one", () => {
    expect(defaultRecoverySecretKeyChoice(true)).toBe("keep");
    expect(defaultRecoverySecretKeyChoice(false)).toBe("new");
  });

  it("draws a new key, and the same one again for a retry with the same choice", async () => {
    const { result } = renderHook(() => useRecoverySecretKey());
    let first!: Awaited<ReturnType<typeof result.current.take>>;
    let again!: Awaited<ReturnType<typeof result.current.take>>;
    await act(async () => {
      first = await result.current.take("alice@example.com", "new");
      again = await result.current.take("Alice@Example.com", "new");
    });

    expect(first.changed).toBe(true);
    expect(() => formatSecretKey(first.key!)).not.toThrow();
    expect(again).toEqual({ key: first.key, changed: false });
  });

  it("keeps the device's stored key, or none", async () => {
    const stored = generateSecretKey();
    store.secretKeys.set(ALICE.profileId, stored.slice());
    const { result } = renderHook(() => useRecoverySecretKey());

    await act(async () => {
      expect((await result.current.take(ALICE.email, "keep")).key).toEqual(stored);
      expect(await result.current.take(ALICE.email, "none")).toEqual({ key: null, changed: true });
    });
  });

  it("refuses to keep a key the device doesn't store", async () => {
    const { result } = renderHook(() => useRecoverySecretKey());

    await act(async () => {
      await expect(result.current.take("carol@example.com", "keep")).rejects.toThrow();
    });
  });

  it("wipes the held key once discarded", async () => {
    const { result } = renderHook(() => useRecoverySecretKey());
    let key: Uint8Array | null = null;
    await act(async () => {
      key = (await result.current.take(ALICE.email, "new")).key;
    });

    act(() => result.current.discard());

    expect(key!.every((byte) => byte === 0)).toBe(true);
  });
});
