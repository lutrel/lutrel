import { toBase64 } from "@repo/util";
import { describe, expect, it } from "vitest";
import {
  formatSecretKey,
  generateSecretKey,
  parseSecretKey,
  SECRET_KEY_BYTES,
} from "../src/secret-key";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ascii = (text: string) => new TextEncoder().encode(text);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function parsed(input: string): string {
  const result = parseSecretKey(input);
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return text(result.secretKey);
}

describe("generateSecretKey", () => {
  it("is the prefix and 26 Crockford characters, new each time", () => {
    const keys = Array.from({ length: 50 }, () => text(generateSecretKey()));
    for (const key of keys) {
      expect(key).toMatch(/^L1[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(key).toHaveLength(SECRET_KEY_BYTES);
    }
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("uses every character of the alphabet", () => {
    const seen = new Set(
      Array.from({ length: 200 }, () => text(generateSecretKey()).slice(2)).join(""),
    );
    expect([...seen].sort().join("")).toBe(ALPHABET);
  });
});

describe("formatSecretKey", () => {
  // Worked by hand from the Luhn mod N algorithm with N = 32 (ADR 0008 D2).
  it.each([
    ["0".repeat(26), "L1-00000-00000-00000-00000-00000-00"],
    ["0".repeat(25) + "1", "L1-00000-00000-00000-00000-00000-1Y"],
    ["0".repeat(24) + "10", "L1-00000-00000-00000-00000-00001-0Z"],
    ["0".repeat(24) + "12", "L1-00000-00000-00000-00000-00001-2V"],
    ["0".repeat(25) + "Z", "L1-00000-00000-00000-00000-00000-Z1"],
  ])("appends the check character to %s", (body, shown) => {
    expect(formatSecretKey(ascii(`L1${body}`))).toBe(shown);
  });

  it("refuses bytes that aren't a canonical key", () => {
    expect(() => formatSecretKey(ascii("L1" + "0".repeat(25)))).toThrow();
    expect(() => formatSecretKey(ascii("L2" + "0".repeat(26)))).toThrow();
    expect(() => formatSecretKey(ascii("L1" + "U".repeat(26)))).toThrow();
  });
});

describe("parseSecretKey", () => {
  const key = text(generateSecretKey());
  const shown = formatSecretKey(ascii(key));

  it("reads back what is shown", () => {
    expect(parsed(shown)).toBe(key);
  });

  it("ignores dashes, spaces and case", () => {
    expect(parsed(shown.replaceAll("-", ""))).toBe(key);
    expect(parsed(` ${shown.replaceAll("-", " ").toLowerCase()}\n`)).toBe(key);
  });

  it("reads O as 0 and I or L as 1", () => {
    const canonical = `L1${"0".repeat(24)}10`;
    expect(parsed("L1-OOOOO-00000-00000-00000-0000I-OZ")).toBe(canonical);
    expect(parsed("L1-00000-00000-00000-00000-0000l-0Z")).toBe(canonical);
  });

  it("catches every single wrong character", () => {
    const fixed = "L1-00000-00000-00000-00000-00001-2V";
    const chars = fixed.replaceAll("-", "").slice(2);
    for (let i = 0; i < chars.length; i++) {
      for (const other of ALPHABET) {
        if (other === chars[i]) continue;
        const typo = `L1${chars.slice(0, i)}${other}${chars.slice(i + 1)}`;
        expect(parseSecretKey(typo), typo).toEqual({ ok: false, reason: "invalid" });
      }
    }
  });

  it.each([
    ["too short", "L1-00000-00000-00000-00000-00001-2"],
    ["too long", "L1-00000-00000-00000-00000-00001-2VV"],
    ["without the prefix", "00000-00000-00000-00000-00001-2V"],
    ["another version", "L2-00000-00000-00000-00000-00001-2V"],
    ["outside the alphabet", "L1-0000U-00000-00000-00000-00001-2V"],
    ["empty", ""],
  ])("refuses a key %s", (_, input) => {
    expect(parseSecretKey(input)).toEqual({ ok: false, reason: "invalid" });
  });

  it("names a recovery key typed into the field", () => {
    const recoveryKey = toBase64(new Uint8Array(32).fill(201));
    const groups = recoveryKey.match(/.{1,11}/g)!.join("  ");
    expect(parseSecretKey(groups)).toEqual({ ok: false, reason: "recovery-key" });
    expect(parseSecretKey(recoveryKey)).toEqual({ ok: false, reason: "recovery-key" });
  });
});
