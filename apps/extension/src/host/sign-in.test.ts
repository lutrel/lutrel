import { formatSecretKey, generateSecretKey, type SecretKey } from "@repo/crypto";
import { describe, expect, it, vi } from "vitest";
import { signInWithTypedKey } from "./sign-in";

/** Records the key each step got, copied: the sign-in wipes it. */
function setup() {
  const got: unknown[] = [];
  const unlockByEmail = vi.fn(
    async (_email: string, _password: string, _prompt?: unknown, key?: SecretKey | null) => {
      got.push(key && Array.from(key));
      return true;
    },
  );
  const steps = { profiles: [], unlockByEmail, loginUser: vi.fn(), unlock: vi.fn() };
  const signIn = (typedKey?: string | null) =>
    signInWithTypedKey(steps, "alice@example.com", "password", undefined, typedKey);
  return { got, unlockByEmail, signIn };
}

describe("signInWithTypedKey", () => {
  it("parses the typed key and wipes it afterwards", async () => {
    const secretKey = generateSecretKey();
    const { got, unlockByEmail, signIn } = setup();
    await expect(signIn(formatSecretKey(secretKey))).resolves.toBe(true);
    expect(got).toEqual([Array.from(secretKey)]);
    expect(unlockByEmail.mock.calls[0]?.[3]?.every((byte) => byte === 0)).toBe(true);
  });

  it.each([null, undefined])("keeps %s distinct", async (typedKey) => {
    const { got, signIn } = setup();
    await signIn(typedKey);
    expect(got).toStrictEqual([typedKey]);
  });

  it("sends nothing for a key that can't be one", async () => {
    const { unlockByEmail, signIn } = setup();
    await expect(signIn("nonsense")).rejects.toThrow("not a valid secret key");
    expect(unlockByEmail).not.toHaveBeenCalled();
  });
});
