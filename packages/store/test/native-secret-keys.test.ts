import { generateSecretKey, type SecretKey } from "@repo/crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { nativeSecretKeys } from "../src/secret-keys.native";

const secureStore = vi.hoisted(() => ({
  items: new Map<string, string>(),
  options: new Map<string, unknown>(),
}));

vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: "after-first-unlock-this-device-only",
  setItemAsync: async (key: string, value: string, options: unknown) => {
    secureStore.items.set(key, value);
    secureStore.options.set(key, options);
  },
  getItemAsync: async (key: string) => secureStore.items.get(key) ?? null,
  deleteItemAsync: async (key: string) => {
    secureStore.items.delete(key);
  },
}));

beforeEach(() => {
  secureStore.items.clear();
  secureStore.options.clear();
});

describe("mobile secret key storage", () => {
  it("keeps one item per profile, on this device only and without a biometric gate", async () => {
    const first: SecretKey = generateSecretKey();
    const second = generateSecretKey();
    await nativeSecretKeys.save("a", first);
    await nativeSecretKeys.save("b", second);

    expect([...secureStore.items.keys()]).toEqual(["lutrel.secret-key.a", "lutrel.secret-key.b"]);
    expect([...secureStore.options.values()]).toEqual([
      { keychainAccessible: "after-first-unlock-this-device-only" },
      { keychainAccessible: "after-first-unlock-this-device-only" },
    ]);
    expect(await nativeSecretKeys.load("a")).toEqual(first);
    expect(await nativeSecretKeys.load("b")).toEqual(second);
  });

  it("reads a missing or cleared item as no key", async () => {
    expect(await nativeSecretKeys.load("a")).toBeNull();
    await nativeSecretKeys.save("a", generateSecretKey());
    await nativeSecretKeys.clear("a");
    expect(await nativeSecretKeys.load("a")).toBeNull();
  });
});
