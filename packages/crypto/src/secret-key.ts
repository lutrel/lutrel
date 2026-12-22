import { fromString } from "@repo/util";
import { wipe } from "./util/secrets-utils";

// Format: ADR 0008 D2. In memory the key is the ASCII of its canonical form, not a string,
// so whoever holds it can wipe it.

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const PREFIX = "L1";
const KEY_CHARS = 26;
const GROUP_LENGTH = 5;

export const SECRET_KEY_BYTES = PREFIX.length + KEY_CHARS;

/** A canonical secret key's ASCII bytes. Whoever made or parsed it wipes it; nothing else does. */
export type SecretKey = Uint8Array;

// A recovery key as shown and pasted: 32 bytes of base64 (`recoveryKeyChunks`), spaces aside.
const RECOVERY_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

const LOOK_ALIKES: Record<string, string> = { O: "0", I: "1", L: "1" };

/** Luhn mod N with N = 32 over Crockford values: the value that makes the sum divisible by 32. */
function checkValue(values: readonly number[]): number {
  let sum = 0;
  let factor = 2;
  for (let i = values.length - 1; i >= 0; i--) {
    const addend = factor * values[i]!;
    sum += Math.floor(addend / 32) + (addend % 32);
    factor = factor === 2 ? 1 : 2;
  }
  return (32 - (sum % 32)) % 32;
}

function keyValues(secretKey: SecretKey): number[] {
  const text = String.fromCharCode(...secretKey);
  if (secretKey.length !== SECRET_KEY_BYTES || !text.startsWith(PREFIX))
    throw new Error("not a canonical secret key");
  return Array.from(text.slice(PREFIX.length), (char) => {
    const value = ALPHABET.indexOf(char);
    if (value < 0) throw new Error("not a canonical secret key");
    return value;
  });
}

/** A new secret key, made on the device. */
export function generateSecretKey(): SecretKey {
  // 256 is a multiple of 32, so the low 5 bits of each byte are uniform.
  const random = crypto.getRandomValues(new Uint8Array(KEY_CHARS));
  const key = new Uint8Array(SECRET_KEY_BYTES);
  key.set(fromString(PREFIX));
  for (let i = 0; i < KEY_CHARS; i++) key[PREFIX.length + i] = ALPHABET.charCodeAt(random[i]! & 31);
  wipe(random);
  return key;
}

/** The key as shown and printed: prefix, groups of five, the check character last. */
export function formatSecretKey(secretKey: SecretKey): string {
  const values = keyValues(secretKey);
  const chars = [...values, checkValue(values)].map((value) => ALPHABET[value]!).join("");
  const groups = chars.match(new RegExp(`.{1,${GROUP_LENGTH}}`, "g")) ?? [];
  return [PREFIX, ...groups].join("-");
}

export type ParsedSecretKey =
  | { ok: true; secretKey: SecretKey }
  | { ok: false; reason: "invalid" | "recovery-key" };

/**
 * A typed or pasted key: dashes, spaces and case don't matter, `O` reads as `0` and `I` / `L`
 * as `1`. Checked on the device only, so a typo never reaches the server.
 */
export function parseSecretKey(input: string): ParsedSecretKey {
  if (RECOVERY_KEY_PATTERN.test(input.replace(/\s+/g, "")))
    return { ok: false, reason: "recovery-key" };
  const compact = input.replace(/[\s-]+/g, "").toUpperCase();
  if (!compact.startsWith(PREFIX) || compact.length !== PREFIX.length + KEY_CHARS + 1)
    return { ok: false, reason: "invalid" };
  const chars = Array.from(compact.slice(PREFIX.length), (char) => LOOK_ALIKES[char] ?? char);
  const values = chars.map((char) => ALPHABET.indexOf(char));
  if (values.some((value) => value < 0)) return { ok: false, reason: "invalid" };
  const check = values.pop();
  if (check !== checkValue(values)) return { ok: false, reason: "invalid" };
  return { ok: true, secretKey: fromString(PREFIX + chars.slice(0, KEY_CHARS).join("")) };
}
