import { inflateSync } from "node:zlib";
import { formatSecretKey, generateSecretKey } from "@repo/crypto";
import { toBase64 } from "@repo/util";
import { describe, expect, it } from "vitest";
import {
  createEmergencyKit,
  emergencyKitFileName,
  recoveryKeyChunks,
} from "../src/account/emergency-kit";
import { parseRecoveryKey } from "../src/recover";

const recoveryKey = Uint8Array.from({ length: 32 }, (_, i) => i * 7 + 3);
const createdAt = new Date(2026, 9, 11, 12, 0);

/** The page's content streams; they are flate-compressed. */
function contentStreams(pdf: Uint8Array): string[] {
  const raw = Buffer.from(pdf).toString("latin1");
  const streams: string[] = [];
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    try {
      streams.push(inflateSync(Buffer.from(match[1] ?? "", "latin1")).toString("latin1"));
    } catch {
      continue;
    }
  }
  return streams;
}

/** The y of every line of text, from its text matrix. */
function textBaselines(pdf: Uint8Array): number[] {
  return contentStreams(pdf).flatMap((content) =>
    [...content.matchAll(/(-?[\d.]+) Tm/g)].map((match) => Number(match[1])),
  );
}

/** The text the page draws: standard-font text is written as hex strings. */
function pageText(pdf: Uint8Array): string {
  const text: string[] = [];
  for (const content of contentStreams(pdf)) {
    for (const hex of content.matchAll(/<([0-9A-Fa-f]+)> Tj/g)) {
      text.push(Buffer.from(hex[1] ?? "", "hex").toString("latin1"));
    }
  }
  return text.join("\n");
}

describe("recoveryKeyChunks", () => {
  it("splits the base64 key into four groups that parse back to the key", () => {
    const chunks = recoveryKeyChunks(recoveryKey);
    expect(chunks).toHaveLength(4);
    expect(chunks.join("")).toBe(toBase64(recoveryKey));
    expect(parseRecoveryKey(chunks.join("  "))).toEqual(recoveryKey);
  });
});

describe("createEmergencyKit", () => {
  it("prints the account's email, server and recovery key", async () => {
    const kit = await createEmergencyKit({
      recoveryKey,
      account: { email: "ada@example.com", serverUrl: "https://vault.example.com/api" },
      appUrl: "https://vault.example.com",
      createdAt,
    });

    expect(kit.fileName).toBe("lutrel-emergency-kit-2026-10-11.pdf");
    expect(Buffer.from(kit.bytes.subarray(0, 5)).toString()).toBe("%PDF-");
    const text = pageText(kit.bytes);
    expect(text).toContain("ada@example.com");
    expect(text).toContain("https://vault.example.com/api");
    expect(text).toContain("https://vault.example.com");
    expect(text).toContain(recoveryKeyChunks(recoveryKey).join("  "));
    expect(text).toContain("Created 2026-10-11");
  });

  it("names no server for a local vault", async () => {
    const kit = await createEmergencyKit({ recoveryKey, name: "Home", createdAt });
    const text = pageText(kit.bytes);
    expect(text).toContain("A vault on this device only");
    expect(text).toContain("Home");
    expect(text).not.toContain("Server");
    expect(text).toContain(recoveryKeyChunks(recoveryKey).join("  "));
  });

  it("prints both keys of an account with a secret key, each with what it is for", async () => {
    const secretKey = generateSecretKey();
    const formatted = formatSecretKey(secretKey);
    const pending = createEmergencyKit({
      recoveryKey,
      secretKey,
      // The longest kit: every optional field.
      account: { email: "ada@example.com", serverUrl: "https://vault.example.com/api" },
      appUrl: "https://vault.example.com",
      name: "Home",
      createdAt,
    });
    // The caller may wipe the key while the PDF is built.
    secretKey.fill(0);
    const kit = await pending;

    const text = pageText(kit.bytes).replaceAll("\n", " ");
    expect(text).toContain(formatted);
    expect(text).toContain(recoveryKeyChunks(recoveryKey).join("  "));
    expect(text).toContain("Needed with your password to sign in on a new device.");
    expect(text).toContain("Replaces your password and secret key if you lose them.");
    // One page: nothing runs off the bottom of it.
    expect(Math.min(...textBaselines(kit.bytes))).toBeGreaterThan(30);
    expect(Buffer.from(kit.bytes).toString("latin1")).not.toContain(formatted);
  });

  it("says nothing of a secret key for an account without one", async () => {
    const kit = await createEmergencyKit({
      recoveryKey,
      account: { email: "ada@example.com", serverUrl: "https://vault.example.com" },
      createdAt,
    });
    expect(pageText(kit.bytes)).not.toMatch(/secret key/i);
  });

  it("keeps the email out of the metadata", async () => {
    const kit = await createEmergencyKit({
      recoveryKey,
      account: { email: "ada@example.com", serverUrl: "https://vault.example.com" },
      createdAt,
    });
    const raw = Buffer.from(kit.bytes).toString("latin1");
    expect(raw).not.toContain("ada@example.com");
    expect(raw).not.toContain(toBase64(recoveryKey));
  });

  it("replaces characters the standard fonts can't encode", async () => {
    const kit = await createEmergencyKit({ recoveryKey, name: "Tresor 🔐 Zürich", createdAt });
    expect(pageText(kit.bytes)).toContain("Tresor ?? Zürich");
  });
});

describe("emergencyKitFileName", () => {
  it("uses the local date", () => {
    expect(emergencyKitFileName(new Date(2026, 0, 5, 23, 59))).toBe(
      "lutrel-emergency-kit-2026-01-05.pdf",
    );
  });
});
