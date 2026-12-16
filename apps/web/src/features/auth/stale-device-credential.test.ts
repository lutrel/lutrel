import type { PreferencesStore } from "@repo/client";
import { staleDeviceCredentialKey } from "@repo/client/src/preferences/preference-keys";
import { removeStaleDeviceCredential } from "@repo/client/src/util/remove-stale-device-credential";
import { describe, expect, it, vi } from "vitest";

function memoryPreferences(initial: Record<string, string> = {}): PreferencesStore {
  const values = new Map(Object.entries(initial));
  return {
    get: (key) => values.get(key) ?? null,
    set: (key, value) => void values.set(key, value),
    remove: (key) => void values.delete(key),
  };
}

const KEY = staleDeviceCredentialKey("p1");

describe("removeStaleDeviceCredential", () => {
  it("deletes the noted credential on the server and forgets the note", async () => {
    const mutate = vi.fn(async () => ({ ok: true }));
    const preferences = memoryPreferences({ [KEY]: "cred-1" });
    await removeStaleDeviceCredential(
      { user: { removeDeviceCredential: { mutate } } },
      preferences,
      "p1",
    );
    expect(mutate).toHaveBeenCalledWith({ credentialId: "cred-1" });
    expect(preferences.get(KEY)).toBeNull();
  });

  it("does nothing without a note", async () => {
    const mutate = vi.fn();
    await removeStaleDeviceCredential(
      { user: { removeDeviceCredential: { mutate } } },
      memoryPreferences(),
      "p1",
    );
    expect(mutate).not.toHaveBeenCalled();
  });

  it("keeps the note when the server call fails", async () => {
    const mutate = vi.fn(async () => {
      throw new Error("down");
    });
    const preferences = memoryPreferences({ [KEY]: "cred-1" });
    await removeStaleDeviceCredential(
      { user: { removeDeviceCredential: { mutate } } },
      preferences,
      "p1",
    );
    expect(preferences.get(KEY)).toBe("cred-1");
  });
});
