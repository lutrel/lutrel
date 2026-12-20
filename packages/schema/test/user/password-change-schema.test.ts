import { describe, expect, it } from "vitest";
import { finishPasswordChangeInputSchema } from "../../src/user/password-change-schema";

function b64(bytes: number): string {
  return Buffer.from(new Uint8Array(bytes)).toString("base64");
}

const valid = {
  attemptId: "3f1c2b4e-8a6d-4c1e-9b7a-2d5e6f708192",
  registrationRecord: b64(98),
  serverKeyWrap: { encryptedAccountKey: b64(48), accountKeyEncryptionNonce: b64(24) },
};

const recoveryKeys = {
  recoveryKekSalt: b64(32),
  encryptedAccountKeyRecovery: b64(48),
  accountKeyEncryptionNonceRecovery: b64(24),
  recoveryVerifier: b64(32),
};

describe("finishPasswordChangeInputSchema", () => {
  it("takes a change without new recovery keys: the server carries them over", () => {
    expect(finishPasswordChangeInputSchema.parse(valid).recoveryKeys).toBeUndefined();
  });

  it("takes a new recovery wrap with its verifier", () => {
    expect(finishPasswordChangeInputSchema.parse({ ...valid, recoveryKeys }).recoveryKeys).toEqual(
      recoveryKeys,
    );
  });

  it("refuses a new recovery wrap without its verifier", () => {
    const { recoveryVerifier: _, ...wrapOnly } = recoveryKeys;
    expect(() =>
      finishPasswordChangeInputSchema.parse({ ...valid, recoveryKeys: wrapOnly }),
    ).toThrow();
  });
});
