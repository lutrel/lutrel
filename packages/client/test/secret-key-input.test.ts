import { formatSecretKey, generateSecretKey } from "@repo/crypto";
import { describe, expect, it } from "vitest";
import {
  secretKeyInputError,
  secretKeyView,
  shownSecretKey,
  signInRefusedDetail,
  submittedSecretKey,
} from "../src/account/secret-key-input";
import { signInErrorMessage } from "../src/hooks/use-login";

const KEY = formatSecretKey(generateSecretKey());

describe("secret key field", () => {
  it("shows a stored key until another is picked or typed", () => {
    expect(secretKeyView(false, "none", "")).toBe("type");
    expect(secretKeyView(true, undefined, "")).toBe("stored");
    expect(secretKeyView(true, undefined, "L1")).toBe("type");
    expect(secretKeyView(true, "none", "")).toBe("none");
  });

  it("sends what it shows", () => {
    expect(shownSecretKey("stored", "", true)).toBeUndefined();
    expect(shownSecretKey("none", "", true)).toBeNull();
    expect(shownSecretKey("type", KEY, true)).toBe(KEY);
    expect(shownSecretKey("type", "  ", false)).toBeNull();
    // The profile's key isn't read yet: the sign-in looks it up.
    expect(shownSecretKey("type", "", undefined)).toBeUndefined();
  });

  it("hands the sign-in the typed key as bytes", () => {
    const secretKey = generateSecretKey();
    expect(submittedSecretKey(formatSecretKey(secretKey))).toEqual(secretKey);
    expect(submittedSecretKey(null)).toBeNull();
    expect(submittedSecretKey(undefined)).toBeUndefined();
  });

  it("rejects a typo and names a recovery key", () => {
    expect(secretKeyInputError("")).toBeUndefined();
    expect(secretKeyInputError(KEY.toLowerCase())).toBeUndefined();
    const typo = KEY.slice(0, -1) + (KEY.endsWith("0") ? "1" : "0");
    expect(secretKeyInputError(typo)).toMatch(/not a valid secret key/);
    expect(secretKeyInputError(`${"A".repeat(43)}=`)).toMatch(/your recovery key/);
  });
});

describe("a refused sign-in with a secret key field", () => {
  const same = "Email, password or secret key is wrong.";

  it.each([
    ["the server", "credentials", undefined],
    ["a profile on this device", undefined, "failed"],
  ] as const)("says one thing for %s", (_, loginError, unlockError) => {
    expect(signInErrorMessage(loginError, unlockError, false, "sent")?.detail).toBe(same);
    expect(signInErrorMessage(loginError, unlockError, false, "empty")?.detail).toBe(
      signInRefusedDetail(true),
    );
    expect(signInRefusedDetail(true)).toBe(`${same} If your account uses a secret key, enter it.`);
  });

  it("leaves the other errors alone", () => {
    expect(signInErrorMessage("unreachable", undefined, false, "empty")?.title).toBe(
      "Can't reach the server.",
    );
  });
});
