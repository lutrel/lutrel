import { fromString } from "@repo/util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  generateTotpSecret,
  getRemainingTime,
  getToken,
  totpSecretFromUri,
  totpUri,
  UnsupportedTotpUriError,
  verifyToken,
} from "../src/totp";

// RFC 6238 Appendix B test vectors, SHA-1, 30s period, 6-digit:
// Secret (ASCII): "12345678901234567890" (20 bytes)
const rfcSecret = fromString("12345678901234567890");

// [unixTimeSeconds, expectedToken]
const rfcVectors: ReadonlyArray<[number, string]> = [
  [59, "287082"],
  [1111111109, "081804"],
  [1111111111, "050471"],
  [1234567890, "005924"],
  [2000000000, "279037"],
  [20000000000, "353130"],
];

describe("getToken — RFC 6238 SHA-1 known-answer vectors", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  for (const [t, expected] of rfcVectors) {
    it(`produces ${expected} at unix time ${t}`, async () => {
      vi.setSystemTime(new Date(t * 1000));
      const token = await getToken(rfcSecret);
      expect(token).toBe(expected);
    });
  }
});

describe("getToken — input handling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(59 * 1000));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("accepts a Uint8Array secret", async () => {
    const token = await getToken(rfcSecret);
    expect(token).toBe("287082");
  });

  it("accepts a base32 string secret equivalent to the same raw bytes", async () => {
    // ASCII "12345678901234567890" -> base32
    const base32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    const token = await getToken(base32);
    expect(token).toBe("287082");
  });

  it("accepts an otpauth URI", async () => {
    const token = await getToken("otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(token).toBe("287082");
  });

  it("refuses an otpauth URI it can't produce codes for", async () => {
    await expect(getToken("otpauth://totp/x?secret=ABC&digits=8")).rejects.toThrow(
      UnsupportedTotpUriError,
    );
    await expect(getToken("otpauth://hotp/x?secret=ABC")).rejects.toThrow(UnsupportedTotpUriError);
  });

  it("returns a 6-digit string", async () => {
    const token = await getToken(rfcSecret);
    expect(token).toMatch(/^[0-9]{6}$/);
  });

  it("is stable within the same 30-second window", async () => {
    vi.setSystemTime(new Date(60 * 1000));
    const a = await getToken(rfcSecret);
    vi.setSystemTime(new Date(89 * 1000));
    const b = await getToken(rfcSecret);
    expect(a).toBe(b);
  });

  it("changes when the 30-second window rolls over", async () => {
    vi.setSystemTime(new Date(60 * 1000));
    const a = await getToken(rfcSecret);
    vi.setSystemTime(new Date(90 * 1000));
    const b = await getToken(rfcSecret);
    expect(a).not.toBe(b);
  });
});

describe("totpSecretFromUri", () => {
  it("takes the secret of an otpauth URI", () => {
    expect(
      totpSecretFromUri(
        "otpauth://totp/GitHub:me%40example.com?issuer=GitHub&secret=JBSWY3DPEHPK3PXP",
      ),
    ).toBe("JBSWY3DPEHPK3PXP");
    expect(totpSecretFromUri(" OTPAUTH://TOTP/x?Secret=ABC%3D%3D&digits=6 ")).toBe("ABC==");
  });

  it("ignores anything else", () => {
    expect(totpSecretFromUri("JBSWY3DPEHPK3PXP")).toBeUndefined();
    expect(totpSecretFromUri("otpauth://hotp/x?secret=ABC")).toBeUndefined();
    expect(totpSecretFromUri("otpauth://totp/x?issuer=GitHub")).toBeUndefined();
    expect(totpSecretFromUri("otpauth://totp/x?secret=%E0%A4%A")).toBeUndefined();
  });

  it("refuses a URI whose codes the secret alone can't produce", () => {
    expect(totpSecretFromUri("otpauth://totp/x?secret=ABC&algorithm=SHA1&digits=6")).toBe("ABC");
    expect(totpSecretFromUri("otpauth://totp/x?secret=ABC&digits=8")).toBeUndefined();
    expect(totpSecretFromUri("otpauth://totp/x?secret=ABC&period=60")).toBeUndefined();
    expect(totpSecretFromUri("otpauth://totp/x?secret=ABC&algorithm=SHA256")).toBeUndefined();
  });
});

describe("getToken — guardrails", () => {
  it("rejects a secret shorter than MIN_SECRET_BYTES (10)", async () => {
    const short = new Uint8Array(5).fill(0xaa);
    await expect(getToken(short)).rejects.toThrow();
  });
});

describe("getRemainingTime", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns 30 at the start of a 30s window", () => {
    vi.setSystemTime(new Date(60 * 1000));
    expect(getRemainingTime()).toBe(30);
  });

  it("returns 1 one second before window end", () => {
    vi.setSystemTime(new Date(89 * 1000));
    expect(getRemainingTime()).toBe(1);
  });

  it("returns a value in [1, 30] for arbitrary times", () => {
    for (let s = 0; s < 120; s++) {
      vi.setSystemTime(new Date(s * 1000));
      const r = getRemainingTime();
      expect(r).toBeGreaterThanOrEqual(1);
      expect(r).toBeLessThanOrEqual(30);
    }
  });
});

describe("verifyToken", () => {
  // RFC vector: "287082" at t=59 (step 1).
  const base32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns the step of a current code", async () => {
    vi.setSystemTime(new Date(59 * 1000));
    expect(await verifyToken(base32, "287082", null)).toBe(1);
  });

  it("accepts the previous and the next step, not two away", async () => {
    vi.setSystemTime(new Date(1111111109 * 1000));
    const code = await getToken(base32);
    const step = Math.floor(1111111109 / 30);

    vi.setSystemTime(new Date((1111111109 + 30) * 1000));
    expect(await verifyToken(base32, code, null)).toBe(step);
    vi.setSystemTime(new Date((1111111109 - 30) * 1000));
    expect(await verifyToken(base32, code, null)).toBe(step);
    vi.setSystemTime(new Date((1111111109 + 61) * 1000));
    expect(await verifyToken(base32, code, null)).toBeNull();
  });

  it("refuses a step at or below lastStep (replay)", async () => {
    vi.setSystemTime(new Date(1111111109 * 1000));
    const code = await getToken(base32);
    const step = (await verifyToken(base32, code, null))!;
    expect(await verifyToken(base32, code, step)).toBeNull();
    expect(await verifyToken(base32, code, step + 1)).toBeNull();
    expect(await verifyToken(base32, code, step - 1)).toBe(step);
  });

  it("refuses wrong and malformed codes", async () => {
    vi.setSystemTime(new Date(59 * 1000));
    expect(await verifyToken(base32, "287083", null)).toBeNull();
    expect(await verifyToken(base32, "28708", null)).toBeNull();
    expect(await verifyToken(base32, "abcdef", null)).toBeNull();
  });

  it("refuses a lastStep from the future instead of throwing", async () => {
    vi.setSystemTime(new Date(59 * 1000));
    expect(await verifyToken(base32, "287082", 1_000_000)).toBeNull();
  });
});

describe("generateTotpSecret / totpUri", () => {
  it("makes a 20-byte base32 secret that tokens verify against", async () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(await verifyToken(secret, await getToken(secret), null)).not.toBeNull();
  });

  it("builds an otpauth URI", () => {
    const uri = totpUri("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", "lutrel", "a@b.c");
    expect(uri).toMatch(/^otpauth:\/\/totp\//);
    expect(uri).toContain("secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(uri).toContain("issuer=lutrel");
  });
});
