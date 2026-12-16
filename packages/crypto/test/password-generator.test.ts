import { afterEach, describe, expect, it, vi } from "vitest";
import {
  generatePassphrase,
  generatePassword,
  PASSPHRASE_DEFAULTS,
  PASSWORD_DEFAULTS,
  PasswordGeneratorError,
  type PasswordOptions,
  SEPARATORS,
} from "../src/password-generator";

// Queued draws replace randomBytes one call at a time; an empty queue falls back to real randomness.
const draws = vi.hoisted(() => [] as Uint8Array[]);
vi.mock("@noble/hashes/utils.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@noble/hashes/utils.js")>();
  return { ...orig, randomBytes: (n?: number) => draws.shift() ?? orig.randomBytes(n) };
});

function u32(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

const baseOpts: PasswordOptions = {
  length: 16,
  uppercase: true,
  lowercase: true,
  digits: true,
  symbols: true,
  avoidAmbiguous: false,
  minDigits: 0,
  minSymbols: 0,
};

afterEach(() => {
  draws.length = 0;
});

describe("generatePassword", () => {
  it("returns exactly the requested length", () => {
    const pwd = generatePassword({ ...baseOpts, length: 24 });
    expect(pwd.length).toBe(24);
  });

  it("floors a fractional length", () => {
    const pwd = generatePassword({ ...baseOpts, length: 12.9 });
    expect(pwd.length).toBe(12);
  });

  it("treats length<=0 as length 1 (minimum)", () => {
    const pwd = generatePassword({ ...baseOpts, length: 0 });
    expect(pwd.length).toBe(1);
  });

  it("uses only the enabled charsets (lowercase only)", () => {
    const pwd = generatePassword({
      ...baseOpts,
      length: 64,
      uppercase: false,
      digits: false,
      symbols: false,
    });
    expect(/^[a-z]+$/.test(pwd)).toBe(true);
  });

  it("uses only the enabled charsets (digits only)", () => {
    const pwd = generatePassword({
      ...baseOpts,
      length: 32,
      uppercase: false,
      lowercase: false,
      symbols: false,
    });
    expect(/^[0-9]+$/.test(pwd)).toBe(true);
  });

  it("strips ambiguous chars when avoidAmbiguous is set", () => {
    const pwd = generatePassword({ ...baseOpts, length: 1024, avoidAmbiguous: true });
    expect(/[O0Il1]/.test(pwd)).toBe(false);
  });

  it("includes ambiguous chars when avoidAmbiguous is false (probabilistic)", () => {
    // Across a long sample the ambiguous set should appear at least once.
    const pwd = generatePassword({ ...baseOpts, length: 4096 });
    expect(/[O0Il1]/.test(pwd)).toBe(true);
  });

  it("honors minDigits", () => {
    const pwd = generatePassword({ ...baseOpts, length: 16, minDigits: 8 });
    const digits = pwd.match(/[0-9]/g)?.length ?? 0;
    expect(digits).toBeGreaterThanOrEqual(8);
  });

  it("honors minSymbols", () => {
    const pwd = generatePassword({ ...baseOpts, length: 16, minSymbols: 6 });
    const symbols = pwd.match(/[!@#$%^&*()_+\-=[\]{}|;:,.<>?]/g)?.length ?? 0;
    expect(symbols).toBeGreaterThanOrEqual(6);
  });

  it("throws when no charset is enabled", () => {
    const opts = { ...baseOpts, uppercase: false, lowercase: false, digits: false, symbols: false };
    expect(() => generatePassword(opts)).toThrow(PasswordGeneratorError);
    expect(() => generatePassword(opts)).toThrow("At least one character set must be enabled");
  });

  it("throws when minDigits + minSymbols exceed length", () => {
    const opts = { ...baseOpts, length: 4, minDigits: 3, minSymbols: 3 };
    expect(() => generatePassword(opts)).toThrow(PasswordGeneratorError);
    expect(() => generatePassword(opts)).toThrow("Minimum requirements exceed password length");
  });

  it("accepts minimums that exactly fill the length", () => {
    const pwd = generatePassword({ ...baseOpts, length: 6, minDigits: 3, minSymbols: 3 });
    expect(pwd.match(/[0-9]/g)?.length).toBe(3);
    expect(pwd.length).toBe(6);
  });

  it("shuffles the required characters instead of leaving them in front", () => {
    // Without the shuffle the 16 required digits would always come first.
    const pwd = generatePassword({
      ...baseOpts,
      length: 64,
      uppercase: false,
      symbols: false,
      minDigits: 16,
    });
    expect(/^[0-9]{16}/.test(pwd)).toBe(false);
  });

  describe("rejection sampling", () => {
    const lowerOnly = { ...baseOpts, length: 1, uppercase: false, digits: false, symbols: false };
    // Largest multiple of 26 below 2^32: draws at or above it would bias the first letters.
    const limit = Math.floor(0x100000000 / 26) * 26;

    it("rejects draws at or above the largest multiple of the charset size", () => {
      draws.push(u32(0xffffffff), u32(limit), u32(27));
      expect(generatePassword(lowerOnly)).toBe("b");
      expect(draws.length).toBe(0);
    });

    it("accepts the last draw below the limit", () => {
      draws.push(u32(limit - 1));
      expect(generatePassword(lowerOnly)).toBe("z");
    });
  });
});

describe("generator defaults", () => {
  it("defaults to a 16-char password from every set with one digit and one symbol", () => {
    expect(PASSWORD_DEFAULTS).toEqual({
      length: 16,
      uppercase: true,
      lowercase: true,
      digits: true,
      symbols: true,
      avoidAmbiguous: false,
      minDigits: 1,
      minSymbols: 1,
    });
  });

  it("defaults to four lowercase dash-separated words without a number", () => {
    expect(PASSPHRASE_DEFAULTS).toEqual({
      wordCount: 4,
      separator: "-",
      capitalize: false,
      includeNumber: false,
    });
  });

  it("offers the separators the passphrase settings show", () => {
    expect(SEPARATORS).toEqual([
      { label: "-", value: "-" },
      { label: "_", value: "_" },
      { label: ".", value: "." },
      { label: ",", value: "," },
      { label: "space", value: " " },
    ]);
  });
});

describe("generatePassphrase", () => {
  it("returns the requested word count joined by the separator", async () => {
    const phrase = await generatePassphrase({
      wordCount: 6,
      separator: "_",
      capitalize: false,
      includeNumber: false,
    });
    expect(phrase.split("_").length).toBe(6);
  });

  it("floors a fractional wordCount", async () => {
    const phrase = await generatePassphrase({
      wordCount: 4.9,
      separator: " ",
      capitalize: false,
      includeNumber: false,
    });
    expect(phrase.split(" ").length).toBe(4);
  });

  it("treats wordCount<=0 as 1", async () => {
    const phrase = await generatePassphrase({
      wordCount: 0,
      separator: "_",
      capitalize: false,
      includeNumber: false,
    });
    expect(phrase.split("_").length).toBe(1);
  });

  it("uses only words from the EFF large wordlist", async () => {
    const { wordlist } = await import("../src/wordlist-eff-large");
    const set = new Set(wordlist);
    const phrase = await generatePassphrase({
      wordCount: 8,
      separator: "_",
      capitalize: false,
      includeNumber: false,
    });
    for (const w of phrase.split("_")) {
      expect(set.has(w)).toBe(true);
    }
  });

  it("capitalizes only the first letter of each wordlist word when capitalize is true", async () => {
    const { wordlist } = await import("../src/wordlist-eff-large");
    const set = new Set(wordlist);
    const phrase = await generatePassphrase({
      wordCount: 5,
      separator: "_",
      capitalize: true,
      includeNumber: false,
    });
    for (const w of phrase.split("_")) {
      const original = w.charAt(0).toLowerCase() + w.slice(1);
      expect(set.has(original)).toBe(true);
      expect(w).toBe(original.charAt(0).toUpperCase() + original.slice(1));
    }
  });

  it("appends a digit to exactly one word when includeNumber is true", async () => {
    const phrase = await generatePassphrase({
      wordCount: 6,
      separator: "_",
      capitalize: false,
      includeNumber: true,
    });
    const wordsWithDigit = phrase.split("_").filter((w) => /[0-9]$/.test(w));
    expect(wordsWithDigit.length).toBe(1);
  });
});

describe("EFF wordlist", () => {
  it("matches the actual wordlist length", async () => {
    const { wordlist } = await import("../src/wordlist-eff-large");
    expect(wordlist.length).toBe(7776);
  });

  it("contains only unique words", async () => {
    const { wordlist } = await import("../src/wordlist-eff-large");
    expect(new Set(wordlist).size).toBe(wordlist.length);
  });
});
