import { argon2idAsync as nobleArgon2idAsync } from "@noble/hashes/argon2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";
import { opaqueConfig, opaqueKsfInThread } from "../src/opaque";
import { OPAQUE_KSF_PARAMS, opaqueArgon2 } from "../src/util/opaque-argon2";

const INPUT = new TextEncoder().encode("lutrel opaque ksf");

describe("opaqueConfig", () => {
  it("is P-384 with SHA-384", () => {
    expect(opaqueConfig.ake.Npk).toBe(49);
    expect(opaqueConfig.hash.Nh).toBe(48);
  });
});

describe("opaqueArgon2", () => {
  // A changed value locks out every account.
  it("derives the pinned value", { timeout: 30_000 }, async () => {
    expect(bytesToHex(await opaqueArgon2(INPUT))).toBe(
      "28f790aff54d53e99028b020bd173e40a7f72825584693b96c9cbb99749b968c6fa4f67a5349f9caf3d4394a2e255759",
    );
  });

  it("is Argon2id at the password KEK floor, as @noble computes it", {
    timeout: 30_000,
  }, async () => {
    expect(OPAQUE_KSF_PARAMS).toMatchObject({ t: 3, m: 64 * 1024, p: 4 });
    const noble = await nobleArgon2idAsync(INPUT, new Uint8Array(16), OPAQUE_KSF_PARAMS);
    expect(bytesToHex(await opaqueKsfInThread.harden(INPUT))).toBe(bytesToHex(noble));
  });

  it("puts out Nh bytes, as RFC 9807 sets for Argon2id", async () => {
    expect(OPAQUE_KSF_PARAMS.dkLen).toBe(opaqueConfig.hash.Nh);
  });
});
