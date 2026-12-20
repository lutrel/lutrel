import { formatSecretKey, generateSecretKey } from "@repo/crypto";
import { fromString, toBase64 } from "@repo/util";
import { describe, expect, it } from "vitest";
import { secretKeyInputError } from "../src/account/secret-key-input";
import { encodeSetupCode, parseSetupCode } from "../src/account/setup-code";

const PREFIX = "lutrel-setup:1:";
const secretKey = generateSecretKey();
const shown = formatSecretKey(secretKey);

const base64Url = (text: string) =>
  toBase64(fromString(text)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

const payload = (code: string) => {
  const body = code.slice(PREFIX.length).replaceAll("-", "+").replaceAll("_", "/");
  return JSON.parse(atob(body)) as unknown;
};

describe("setup code (ADR 0008 D5)", () => {
  it("holds only the email and the key", () => {
    const code = encodeSetupCode("alice@example.com", secretKey);

    expect(code).toMatch(/^lutrel-setup:1:[A-Za-z0-9_-]+$/);
    expect(payload(code)).toEqual({ email: "alice@example.com", secretKey: shown });
  });

  it("reads back, wrapped or padded with whitespace", () => {
    const code = encodeSetupCode("alice@example.com", secretKey);
    const wrapped = `  ${code.slice(0, 40)}\n${code.slice(40)}\n`;

    expect(parseSetupCode(wrapped)).toEqual({ email: "alice@example.com", secretKey: shown });
  });

  it.each([
    ["other text", "alice@example.com"],
    ["a key alone", shown],
    ["another version", `lutrel-setup:2:${base64Url("{}")}`],
    ["no body", PREFIX],
    ["not base64url", `${PREFIX}!!!`],
    ["not JSON", `${PREFIX}${base64Url("hello")}`],
    ["no object", `${PREFIX}${base64Url("null")}`],
    ["no key", `${PREFIX}${base64Url(JSON.stringify({ email: "alice@example.com" }))}`],
    ["a bad email", `${PREFIX}${base64Url(JSON.stringify({ email: "alice", secretKey: shown }))}`],
    [
      "a bad key",
      `${PREFIX}${base64Url(JSON.stringify({ email: "alice@example.com", secretKey: "L1-NOPE" }))}`,
    ],
  ])("reads nothing from %s", (_what, text) => {
    expect(parseSetupCode(text)).toBeUndefined();
  });

  it("tells a whole code that wasn't split from a cut-off one", () => {
    const code = encodeSetupCode("alice@example.com", secretKey);

    expect(secretKeyInputError(code)).toBe("That setup code is for another account.");
  });

  it("names a cut-off code in the key field", () => {
    const code = encodeSetupCode("alice@example.com", secretKey);

    expect(secretKeyInputError(code.slice(0, -10))).toBe(
      "That's not a complete setup code. Copy all of it.",
    );
  });
});
