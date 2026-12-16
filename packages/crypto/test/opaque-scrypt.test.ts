import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";
import { opaqueScrypt } from "../src/util/opaque-scrypt";

describe("opaqueScrypt", () => {
  // Computed with @cloudflare/opaque-ts's ScryptMemHardFn: a changed value locks out every account.
  it("matches opaque-ts's built-in scrypt KSF byte for byte", () => {
    const out = opaqueScrypt(new TextEncoder().encode("lutrel opaque ksf"));
    expect(bytesToHex(out)).toBe(
      "1ababadafdbc777f3c3b190ea85d8074abee69eb3aae688b33798c1246004ebf",
    );
  });
});
