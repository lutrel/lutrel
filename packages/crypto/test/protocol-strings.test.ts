import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ACCOUNT_EVENT_DEVICE_AAD } from "../src/user-key-pair";
import { hkdfInfo, OPAQUE_SERVER_IDENTITY } from "../src/util/constants";

const toString = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

// These strings are bound into every ciphertext and OPAQUE envelope: changing one
// makes existing data undecryptable, so each is pinned to its exact value.
describe("protocol strings", () => {
  it("pins the OPAQUE server identity", () => {
    expect(OPAQUE_SERVER_IDENTITY).toBe("lutrel");
  });

  it("pins the hkdf domain strings", () => {
    const { sealKey, opaquePassword, deviceSessionKey, deviceNameHashKey, emailCode, mailDomain } =
      hkdfInfo;
    const actual = [
      sealKey,
      opaquePassword,
      deviceSessionKey,
      hkdfInfo.anonymousSealKey,
      deviceNameHashKey,
      emailCode,
      mailDomain,
      hkdfInfo.serverAccountKey,
      hkdfInfo.opaquePasswordSecretKey,
      hkdfInfo.desktopDeviceKey,
    ].map(toString);
    expect(actual).toEqual([
      "lutrel/seal/auth/v2",
      "lutrel/opaque-password/v1",
      "lutrel/device-session/v2",
      "lutrel/seal/anonymous/v2",
      "lutrel/device-name-hash/v1",
      "lutrel/email-code/v1",
      "lutrel/mail-domain/v1",
      "lutrel/server-account-key/v1",
      "lutrel/opaque-password/secret-key/v1",
      "lutrel/desktop-device-key/v2",
    ]);
  });

  it("pins the account event device AAD", () => {
    expect(toString(ACCOUNT_EVENT_DEVICE_AAD)).toBe("lutrel/account-event-device/v2");
  });

  // The remaining AADs are module-private: pin the literals in the source.
  it.each([
    [
      "user-keys.ts",
      [
        "lutrel/account-key/v1",
        "lutrel/pending-recovery/v1",
        "lutrel/vault-key/v1/${vaultId}/${keyVersion}",
        "lutrel/previous-vault-key/v1/${vaultId}/${keyVersion}",
      ],
    ],
    [
      "user-key-pair.ts",
      [
        "lutrel/user-private-key/v2/${keyVersion}",
        "lutrel/public-key-fingerprint/v2",
        "lutrel/vault-key-seal/v2/${vaultId}/${keyVersion}",
      ],
    ],
    ["device-login.ts", ["lutrel/device-login/v2"]],
    ["desktop-device-key.ts", ["lutrel/desktop-device-login/v2"]],
    [
      "vault-data.ts",
      [
        "lutrel/record/${cryptoVersion}/${stage}/${vaultId}/${recordId}",
        "lutrel/vault-meta/v1/${vaultId}",
      ],
    ],
    ["export-envelope.ts", ["lutrel/export/v${EXPORT_FORMAT_VERSION}"]],
  ])("pins the AAD literals of %s", (file, literals) => {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    for (const literal of literals) expect(source).toContain(literal);
    expect(source).not.toContain("passmgr/");
  });
});
