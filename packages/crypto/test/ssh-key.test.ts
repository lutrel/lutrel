import { concatBytes } from "@noble/hashes/utils.js";
import { fromBase64, fromString, toBase64 } from "@repo/util";
import { describe, expect, it } from "vitest";
import {
  generateSshKeyPair,
  sshKeyFingerprint,
  sshPrivateKeyFormat,
  sshPublicKeyFromPrivateKey,
} from "../src/ssh-key";

// `ssh-keygen -t ed25519 -N "" -C test@example`, and the passphrase-protected
// copy of the same key (`ssh-keygen -p -N secret`).
const PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMk5TTjKvYt2fXcgU9jovWCt5PkExCus5i2+9D/hf2HA test@example";
// A throwaway test key, never used anywhere.
const ENCRYPTED_PRIVATE_KEY = `-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAACmFlczI1Ni1jdHIAAAAGYmNyeXB0AAAAGAAAABBu4+tYcy
yOtLP8m4+zzvVuAAAAGAAAAAEAAAAzAAAAC3NzaC1lZDI1NTE5AAAAIMk5TTjKvYt2fXcg
U9jovWCt5PkExCus5i2+9D/hf2HAAAAAkH2uKZiB3IKSzvh8EZ/PZV99gELRi+1NeqBNV1
y1PMeoA6rzBLwl/EAC11VSO74pW0OQK/keCKXr1aVW7zR3R2CQ07MAEw2P48yI8DjRWss8
ysT9kDblYqqyHNUYkLEMjUr1AXKy3lmgGVe+hr+hs0wwSVy0/uMApl08DnBtc5FdZf8dJ1
myvPdTJzWqYQQu2g==
-----END OPENSSH PRIVATE KEY-----
`;
const FINGERPRINT = "SHA256:dcQ/F9kOdnKBfKHQeHp2TAtEay17/DecDTQyoHCXkLA";
const PUBLIC_BLOB = fromBase64(PUBLIC_KEY.split(" ")[1] ?? "");
const PUBLIC_LINE = PUBLIC_KEY.replace(" test@example", "");
const BEGIN = "-----BEGIN OPENSSH PRIVATE KEY-----";
const END = "-----END OPENSSH PRIVATE KEY-----";

function uint32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

function sshString(value: Uint8Array | string): Uint8Array {
  const bytes = typeof value === "string" ? fromString(value) : value;
  return concatBytes(uint32(bytes.length), bytes);
}

/** An openssh-key-v1 file around `section` (the private part), as PEM. */
function keyFile({
  magic = "openssh-key-v1\0",
  cipher = "none",
  publicBlob = sshString(PUBLIC_BLOB),
  section = new Uint8Array(),
}: {
  magic?: string;
  cipher?: string;
  publicBlob?: Uint8Array;
  section?: Uint8Array;
}): string {
  const file = concatBytes(
    fromString(magic),
    sshString(cipher),
    sshString(cipher === "none" ? "none" : "bcrypt"),
    sshString(""),
    uint32(1),
    publicBlob,
    sshString(section),
  );
  return pem(file);
}

function pem(file: Uint8Array): string {
  return `${BEGIN}\n${toBase64(file)}\n${END}\n`;
}

/** An unencrypted Ed25519 private section: check ints, key type, public, secret, then `rest`. */
function ed25519Section(...rest: Uint8Array[]): Uint8Array {
  const publicKey = PUBLIC_BLOB.subarray(PUBLIC_BLOB.length - 32);
  return concatBytes(
    new Uint8Array(8),
    sshString("ssh-ed25519"),
    sshString(publicKey),
    sshString(new Uint8Array(64)),
    ...rest,
  );
}

class Reader {
  offset = 0;
  constructor(readonly bytes: Uint8Array) {}
  uint32(): number {
    const value = new DataView(this.bytes.buffer, this.bytes.byteOffset).getUint32(this.offset);
    this.offset += 4;
    return value;
  }
  string(): Uint8Array {
    const length = this.uint32();
    this.offset += length;
    return this.bytes.subarray(this.offset - length, this.offset);
  }
  text(): string {
    return new TextDecoder().decode(this.string());
  }
}

function pemBody(privateKey: string): string[] {
  const lines = privateKey.trim().split("\n");
  expect(lines[0]).toBe(BEGIN);
  expect(lines.at(-1)).toBe(END);
  return lines.slice(1, -1);
}

describe("generateSshKeyPair", () => {
  it("writes a private key file whose public key matches the public line", () => {
    const { publicKey, privateKey } = generateSshKeyPair("lin@laptop");

    expect(publicKey).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI\S+ lin@laptop$/);
    expect(privateKey).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
    expect(sshPublicKeyFromPrivateKey(privateKey)).toBe(publicKey);
  });

  it("leaves the comment off when there is none", () => {
    expect(generateSshKeyPair().publicKey.split(" ")).toHaveLength(2);
  });

  it("wraps the PEM body at 70 characters, as ssh-keygen does", () => {
    const body = pemBody(generateSshKeyPair("lin@laptop").privateKey);

    expect(body.length).toBeGreaterThan(1);
    for (const line of body.slice(0, -1)) expect(line).toHaveLength(70);
    expect(body.at(-1)?.length).toBeLessThanOrEqual(70);
  });

  it("writes an unencrypted openssh-key-v1 file with one key", () => {
    const { publicKey, privateKey } = generateSshKeyPair("lin@laptop");
    const file = fromBase64(pemBody(privateKey).join(""));

    expect(new TextDecoder().decode(file.subarray(0, 15))).toBe("openssh-key-v1\0");
    const reader = new Reader(file.subarray(15));
    expect(reader.text()).toBe("none"); // cipher
    expect(reader.text()).toBe("none"); // kdf
    expect(reader.string()).toHaveLength(0); // kdf options
    expect(reader.uint32()).toBe(1);
    expect(toBase64(reader.string())).toBe(publicKey.split(" ")[1]);
  });

  // Comments of 0..7 bytes need every padding length from 0 to 7.
  it.each([0, 1, 2, 3, 4, 5, 6, 7])(
    "pads the private section to 8 bytes with 1, 2, 3, … (comment of %i bytes)",
    (length) => {
      const comment = "c".repeat(length);
      const file = fromBase64(pemBody(generateSshKeyPair(comment).privateKey).join(""));
      const reader = new Reader(file.subarray(15));
      for (let i = 0; i < 3; i++) reader.string(); // cipher, kdf, kdf options
      reader.uint32(); // key count
      reader.string(); // public key
      const section = new Reader(reader.string());

      expect(section.bytes.length % 8).toBe(0);
      expect(section.bytes.subarray(0, 4)).toEqual(section.bytes.subarray(4, 8));
      section.offset = 8;
      expect(section.text()).toBe("ssh-ed25519");
      expect(section.string()).toHaveLength(32);
      expect(section.string()).toHaveLength(64);
      expect(section.text()).toBe(comment);
      const padding = [...section.bytes.subarray(section.offset)];
      expect(padding).toEqual(Array.from({ length: padding.length }, (_, i) => i + 1));
    },
  );

  it("generates a new key every time", () => {
    expect(generateSshKeyPair().publicKey).not.toBe(generateSshKeyPair().publicKey);
  });
});

describe("sshKeyFingerprint", () => {
  it("matches ssh-keygen -l", () => {
    expect(sshKeyFingerprint(PUBLIC_KEY)).toBe(FINGERPRINT);
  });

  it("ignores surrounding and repeated whitespace", () => {
    expect(sshKeyFingerprint(`  ${PUBLIC_KEY.replace(" ", " \t ")}\n`)).toBe(FINGERPRINT);
  });

  it.each([
    ["an empty line", ""],
    ["a key type only", "ssh-ed25519"],
    ["broken base64", "ssh-ed25519 not*base64"],
    ["a mismatched key type", PUBLIC_KEY.replace("ssh-ed25519", "ssh-rsa")],
  ])("is undefined for %s", (_, line) => {
    expect(sshKeyFingerprint(line)).toBeUndefined();
  });
});

describe("sshPublicKeyFromPrivateKey", () => {
  it("reads the public key of a passphrase-protected file, without its comment", () => {
    expect(sshPublicKeyFromPrivateKey(ENCRYPTED_PRIVATE_KEY)).toBe(
      PUBLIC_KEY.replace(" test@example", ""),
    );
  });

  it("reads the comment of an unencrypted file", () => {
    const privateKey = keyFile({
      section: ed25519Section(sshString("test@example"), uint32(0x01020304)),
    });
    expect(sshPublicKeyFromPrivateKey(privateKey)).toBe(PUBLIC_KEY);
  });

  it("reads an unencrypted file whose section ends with an empty comment", () => {
    const privateKey = keyFile({ section: ed25519Section(sshString("")) });
    expect(sshPublicKeyFromPrivateKey(privateKey)).toBe(PUBLIC_LINE);
  });

  it("reads no comment from an unencrypted key of another type", () => {
    const rsaBlob = concatBytes(sshString("ssh-rsa"), sshString("e"), sshString("n"));
    // RSA's private fields are n, e, d, iqmp, p, q: an Ed25519 reading would take d for the comment.
    const section = concatBytes(
      new Uint8Array(8),
      sshString("ssh-rsa"),
      ...["n", "e", "d", "iqmp", "p", "q", "comment"].map((field) => sshString(field)),
    );
    const privateKey = keyFile({ publicBlob: sshString(rsaBlob), section });

    expect(sshPublicKeyFromPrivateKey(privateKey)).toBe(`ssh-rsa ${toBase64(rsaBlob)}`);
  });

  it("is undefined when a length runs past the end of the file", () => {
    const file = concatBytes(
      fromString("openssh-key-v1\0"),
      sshString("aes256-ctr"),
      sshString("bcrypt"),
      sshString(""),
      uint32(1),
      uint32(PUBLIC_BLOB.length + 1000),
      PUBLIC_BLOB,
    );
    expect(sshPublicKeyFromPrivateKey(pem(file))).toBeUndefined();
  });

  it("is undefined for a wrong magic", () => {
    const section = ed25519Section(sshString(""));
    expect(sshPublicKeyFromPrivateKey(keyFile({ section }))).toBe(PUBLIC_LINE);
    expect(
      sshPublicKeyFromPrivateKey(keyFile({ magic: "openssh-key-v2\0", section })),
    ).toBeUndefined();
    expect(
      sshPublicKeyFromPrivateKey(keyFile({ magic: "OPENSSH-KEY-V1\0", section })),
    ).toBeUndefined();
  });

  it("is undefined without an intact BEGIN line", () => {
    const privateKey = keyFile({ section: ed25519Section(sshString("")) });
    expect(sshPublicKeyFromPrivateKey(privateKey)).toBe(PUBLIC_LINE);
    expect(
      sshPublicKeyFromPrivateKey(privateKey.replace(BEGIN, BEGIN.slice(0, -1))),
    ).toBeUndefined();
  });

  it("is undefined for anything but an openssh-key-v1 file", () => {
    expect(sshPublicKeyFromPrivateKey("-----BEGIN RSA PRIVATE KEY-----\nAAAA\n")).toBeUndefined();
    expect(sshPublicKeyFromPrivateKey("hello")).toBeUndefined();
  });
});

// Built, not written out: gitleaks reads a literal PEM header with a body as a leaked key.
const pemHeader = (label?: string) => `-----BEGIN ${label ? `${label} ` : ""}PRIVATE KEY-----`;

describe("sshPrivateKeyFormat", () => {
  it("names an OpenSSH key with its type, encrypted or not", () => {
    expect(sshPrivateKeyFormat(generateSshKeyPair().privateKey)).toBe("OpenSSH · ssh-ed25519");
    expect(sshPrivateKeyFormat(ENCRYPTED_PRIVATE_KEY)).toBe("OpenSSH · ssh-ed25519");
  });

  it("names PEM and PKCS#8 files by their label", () => {
    expect(sshPrivateKeyFormat("-----BEGIN RSA PRIVATE KEY-----\nMIIE")).toBe("PEM (RSA)");
    expect(sshPrivateKeyFormat("-----BEGIN PRIVATE KEY-----\nMIIE")).toBe("PKCS#8");
    expect(sshPrivateKeyFormat("-----BEGIN ENCRYPTED PRIVATE KEY-----")).toBe("PKCS#8, encrypted");
    expect(sshPrivateKeyFormat(pemHeader("EC"))).toBe("PEM (EC)");
    expect(sshPrivateKeyFormat(pemHeader("DSA"))).toBe("PEM (DSA)");
    expect(sshPrivateKeyFormat(pemHeader("ANY OTHER"))).toBe("PEM (ANY OTHER)");
  });

  it("names an OpenSSH key without a type when its body is unreadable", () => {
    expect(sshPrivateKeyFormat(`${BEGIN}\nnot a key\n${END}\n`)).toBe("OpenSSH");
  });

  it("names the first key of a paste with several", () => {
    const paste = `${pemHeader()}\nMIIE\n-----END PRIVATE KEY-----\n${ENCRYPTED_PRIVATE_KEY}`;
    expect(sshPrivateKeyFormat(paste)).toBe("PKCS#8");
  });

  it("is undefined without a private key label", () => {
    expect(sshPrivateKeyFormat("")).toBeUndefined();
    expect(sshPrivateKeyFormat(PUBLIC_KEY)).toBeUndefined();
  });
});
