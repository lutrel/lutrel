import { formatSecretKey, parseSecretKey, type SecretKey, wipe } from "@repo/crypto";
import { emailSchema } from "@repo/schema";
import { fromBase64, fromString, toBase64 } from "@repo/util";

// The code a signed-in device shows to add another one (ADR 0008 D5).
const PREFIX = "lutrel-setup:";
const VERSION = "1:";

/** `secretKey` as the sign-in field takes it. */
export type SetupCode = { email: string; secretKey: string };

export function encodeSetupCode(email: string, secretKey: SecretKey): string {
  const json = JSON.stringify({ email, secretKey: formatSecretKey(secretKey) });
  const body = toBase64(fromString(json))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  return PREFIX + VERSION + body;
}

/** Whether a text is meant as a setup code, readable or not. */
export function isSetupCode(text: string): boolean {
  return text.trim().startsWith(PREFIX);
}

function decodeBody(body: string): unknown {
  const base64 = body.replaceAll("-", "+").replaceAll("_", "/");
  const bytes = fromBase64(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** A scanned or pasted setup code; whitespace from a wrapped paste doesn't matter. */
export function parseSetupCode(text: string): SetupCode | undefined {
  const compact = text.replace(/\s+/g, "");
  if (!compact.startsWith(PREFIX + VERSION)) return undefined;
  try {
    const value = decodeBody(compact.slice(PREFIX.length + VERSION.length));
    const { email, secretKey } = (value ?? {}) as Partial<Record<keyof SetupCode, unknown>>;
    const address = emailSchema.safeParse(email);
    if (!address.success || typeof secretKey !== "string") return undefined;
    const parsed = parseSecretKey(secretKey);
    if (!parsed.ok) return undefined;
    const shown = formatSecretKey(parsed.secretKey);
    wipe(parsed.secretKey);
    return { email: address.data, secretKey: shown };
  } catch {
    return undefined;
  }
}
