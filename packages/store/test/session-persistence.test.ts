import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearLoginBundle,
  hasLoginBundle,
  isPersistentLoginAvailable,
  type LoginBundleStorage,
  loadLoginBundle,
  persistLoginBundle,
  setLoginBundleStorage,
} from "../src/session-persistence";

function memoryStorage(items = new Map<string, string>()) {
  return {
    items,
    save: vi.fn(async (profileId: string, bundle: string) => {
      items.set(profileId, bundle);
    }),
    load: vi.fn(async (profileId: string) => items.get(profileId) ?? null),
    clear: vi.fn(async (profileId: string) => {
      items.delete(profileId);
    }),
  } satisfies LoginBundleStorage & { items: Map<string, string> };
}

const BUNDLE = {
  accountKeyB64: "a2V5",
  server: { sessionId: "s", authKeyB64: "k", authSaltB64: "t" },
};

afterEach(() => setLoginBundleStorage(null));

describe("web login bundle persistence", () => {
  it("persists nothing in a browser", async () => {
    expect(isPersistentLoginAvailable()).toBe(false);
    await persistLoginBundle("p", BUNDLE);
    expect(await loadLoginBundle("p")).toBeNull();
    expect(await hasLoginBundle("p")).toBe(false);
  });

  it("keeps the bundle in the storage it is handed", async () => {
    const storage = memoryStorage();
    setLoginBundleStorage(storage);

    expect(isPersistentLoginAvailable()).toBe(true);
    await persistLoginBundle("p", BUNDLE);
    expect(await loadLoginBundle("p")).toEqual(BUNDLE);
    expect(await hasLoginBundle("p")).toBe(true);

    await clearLoginBundle("p");
    expect(storage.items.size).toBe(0);
    expect(await loadLoginBundle("p")).toBeNull();
  });

  it.each(["not json", "null", JSON.stringify({ vaultKeyB64: "x" })])(
    "drops a malformed bundle (%s)",
    async (raw) => {
      const storage = memoryStorage(new Map([["p", raw]]));
      setLoginBundleStorage(storage);

      expect(await loadLoginBundle("p")).toBeNull();
      expect(storage.clear).toHaveBeenCalledWith("p");
    },
  );

  it("runs a clear after a save started before it, so the save can't bring the bundle back", async () => {
    const storage = memoryStorage();
    let finishSave = () => {};
    storage.save.mockImplementationOnce(
      (profileId, bundle) =>
        new Promise<void>((resolve) => {
          finishSave = () => {
            storage.items.set(profileId, bundle);
            resolve();
          };
        }),
    );
    setLoginBundleStorage(storage);

    const save = persistLoginBundle("p", BUNDLE);
    const clear = clearLoginBundle("p");
    await Promise.resolve();
    expect(storage.clear).not.toHaveBeenCalled();
    finishSave();
    await Promise.all([save, clear]);

    expect(storage.items.size).toBe(0);
  });

  it("a failed save doesn't block the clear after it", async () => {
    const storage = memoryStorage(new Map([["p", "old"]]));
    storage.save.mockRejectedValueOnce(new Error("keychain denied"));
    setLoginBundleStorage(storage);

    await expect(persistLoginBundle("p", BUNDLE)).rejects.toThrow("keychain denied");
    await clearLoginBundle("p");

    expect(storage.items.size).toBe(0);
  });

  it("reads a storage failure as no bundle", async () => {
    const storage = memoryStorage();
    storage.load.mockRejectedValue(new Error("keychain denied"));
    setLoginBundleStorage(storage);

    expect(await loadLoginBundle("p")).toBeNull();
    expect(storage.clear).not.toHaveBeenCalled();
  });
});
