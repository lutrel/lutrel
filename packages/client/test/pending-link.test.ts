import { generateSecretKey, genKey, openPendingRecovery, sealPendingRecovery } from "@repo/crypto";
import { toBase64 } from "@repo/util";
import { describe, expect, it } from "vitest";
import { openLinkKeys, openOwnKit, sealLinkKeys, sealOwnKit } from "../src/account/pending-link";

const email = "alice@example.com";
const recovery = {
  recoveryKekSalt: toBase64(new Uint8Array(32).fill(4)),
  encryptedAccountKeyRecovery: toBase64(new Uint8Array(48).fill(5)),
  accountKeyEncryptionNonceRecovery: toBase64(new Uint8Array(24).fill(6)),
  recoveryVerifier: toBase64(new Uint8Array(32).fill(7)),
};

describe("pending link seal (ADR 0008 D4, Linking)", () => {
  it("opens to the email, key and recovery wrap it sealed, with the account key only", () => {
    const accountKey = genKey();
    const secretKey = generateSecretKey();
    const sealed = sealLinkKeys(accountKey, { email, secretKey, recovery });

    expect(JSON.stringify(sealed)).not.toContain(email);
    expect(openLinkKeys(accountKey, sealed)).toEqual({ email, secretKey, recovery });
    expect(() => openLinkKeys(genKey(), sealed)).toThrow();
  });

  it("never opens as a pending recovery, nor one as it", () => {
    const accountKey = genKey();
    const link = sealLinkKeys(accountKey, { email, secretKey: generateSecretKey(), recovery });
    const reset = sealPendingRecovery(accountKey, new TextEncoder().encode("{}"));

    expect(() => openPendingRecovery(accountKey, link)).toThrow();
    expect(() => openLinkKeys(accountKey, reset)).toThrow();
  });
});
describe("vault kit seal (ADR 0008 D4, Linking)", () => {
  const kit = { email, hasSecretKey: false };

  it("opens to what it sealed, with the account key only", () => {
    const accountKey = genKey();
    const sealed = sealOwnKit(accountKey, kit);

    expect(JSON.stringify(sealed)).not.toContain(email);
    expect(openOwnKit(accountKey, sealed)).toEqual(kit);
    expect(() => openOwnKit(genKey(), sealed)).toThrow();
  });

  it("never opens as a pending link, nor one as it", () => {
    const accountKey = genKey();
    const link = sealLinkKeys(accountKey, { email, secretKey: generateSecretKey(), recovery });

    expect(() => openOwnKit(accountKey, link)).toThrow();
    expect(() => openLinkKeys(accountKey, sealOwnKit(accountKey, kit))).toThrow();
  });
});
