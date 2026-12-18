import { fromBase64, toBase64 } from "@repo/util";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** The bytes of padded base64 `b64`, spelled with an unused low bit of its last digit set. */
export function nonCanonicalBase64(b64: string): string {
  const last = b64.indexOf("=") - 1;
  if (last < 0) throw new Error("no padding: every bit of the last digit is used");
  const flipped = ALPHABET[ALPHABET.indexOf(b64[last]!) ^ 0b01]!;
  return b64.slice(0, last) + flipped + b64.slice(last + 1);
}

/**
 * `b64` if it is padded, else its bytes one short: a length that is a multiple of 3 uses every bit of
 * the last digit, so `nonCanonicalBase64` would have no bit to set.
 */
export function withSpareBits(b64: string): string {
  return b64.includes("=") ? b64 : toBase64(fromBase64(b64).slice(0, -1));
}
