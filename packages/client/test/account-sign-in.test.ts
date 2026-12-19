import { generateSecretKey } from "@repo/crypto";
import type { VaultUnlockInfo } from "@repo/schema";
import type { ProfileEntry } from "@repo/store";
import { describe, expect, it, vi } from "vitest";
import { type AccountSignInSteps, signInToAccount } from "../src/account/account-sign-in";

const alice = { mode: "linked", email: "alice@example.com" } as ProfileEntry;
const info = {} as VaultUnlockInfo;

function steps(overrides: Partial<AccountSignInSteps> = {}) {
  return {
    profiles: [alice],
    unlockByEmail: vi.fn<AccountSignInSteps["unlockByEmail"]>().mockResolvedValue(undefined),
    loginUser: vi.fn<AccountSignInSteps["loginUser"]>().mockResolvedValue(info),
    unlock: vi.fn<AccountSignInSteps["unlock"]>().mockResolvedValue(true),
    ...overrides,
  };
}

describe("signInToAccount", () => {
  it("opens a profile on the device without the server login", async () => {
    const s = steps({ unlockByEmail: vi.fn().mockResolvedValue(true) });
    const onOpening = vi.fn();
    expect(await signInToAccount(s, "Alice@Example.com", "pw", undefined, onOpening)).toBe(true);

    expect(s.loginUser).not.toHaveBeenCalled();
    expect(onOpening.mock.calls).toEqual([[true]]);
  });

  it("says the device's copy didn't open", async () => {
    const s = steps({ unlockByEmail: vi.fn().mockResolvedValue(false) });
    const onOpening = vi.fn();
    expect(await signInToAccount(s, "alice@example.com", "wrong", undefined, onOpening)).toBe(
      false,
    );

    expect(s.loginUser).not.toHaveBeenCalled();
    expect(onOpening.mock.calls).toEqual([[true], [false]]);
  });

  it("logs in an account new to the device, opening only once the server answered", async () => {
    const s = steps();
    const onOpening = vi.fn();
    expect(await signInToAccount(s, "bob@example.com", "pw", undefined, onOpening)).toBe(true);

    expect(s.loginUser).toHaveBeenCalledWith("bob@example.com", "pw", undefined, undefined);
    expect(onOpening.mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(s.loginUser).mock.invocationCallOrder[0] ?? Infinity,
    );
    // Its login used no key: the profile it opens keeps none.
    expect(s.unlock).toHaveBeenCalledWith(info, null);
  });

  it("hands the typed secret key to every step, as a copy wiped afterwards", async () => {
    const secretKey = generateSecretKey();
    const typed = secretKey.slice();
    const seen: Uint8Array[] = [];
    const keep = (key?: Uint8Array | null) => {
      if (key) seen.push(key);
    };
    const s = steps({
      unlockByEmail: vi.fn(async (_e, _p, _prompt, key) => {
        keep(key);
        expect(key).toEqual(typed);
        return undefined;
      }),
      loginUser: vi.fn(async (_e, _p, _prompt, key) => {
        keep(key);
        expect(key).toEqual(typed);
        return info;
      }),
      unlock: vi.fn(async (_info, key) => {
        keep(key);
        expect(key).toEqual(typed);
        return true;
      }),
    });

    expect(await signInToAccount(s, "bob@example.com", "pw", undefined, undefined, secretKey)).toBe(
      true,
    );

    expect(seen).toHaveLength(3);
    expect(seen.every((key) => key !== secretKey && key.every((b) => b === 0))).toBe(true);
    expect(secretKey).toEqual(typed);
  });

  it("passes 'sign in without a secret key' on as null", async () => {
    const s = steps({ unlockByEmail: vi.fn().mockResolvedValue(true) });

    await signInToAccount(s, "alice@example.com", "pw", undefined, undefined, null);

    expect(s.unlockByEmail).toHaveBeenCalledWith("alice@example.com", "pw", undefined, null);
  });

  it("opens nothing when the server login failed", async () => {
    const s = steps({ loginUser: vi.fn().mockResolvedValue(undefined) });
    const onOpening = vi.fn();
    expect(await signInToAccount(s, "bob@example.com", "pw", undefined, onOpening)).toBe(false);

    expect(s.unlock).not.toHaveBeenCalled();
    expect(onOpening).not.toHaveBeenCalled();
  });
});
