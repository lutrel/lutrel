import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { toBase64 } from "@repo/util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isKdbx,
  KDBX_LIMITS,
  type KdbxArgon2,
  type KdbxCredentials,
  KdbxInvalidKeyError,
  KdbxUnsupportedError,
  openKdbx,
} from "../src/kdbx";
import { argon2Async } from "../src/util/argon2-impl";
import { GzipTooLargeError, gunzipBounded } from "../src/util/gunzip-bounded";
import {
  ARGON2_OUTPUT,
  i32le,
  KDF_UUID,
  type KdbxSpec,
  STREAM,
  u16le,
  u32le,
  u64le,
  writeKdbx,
} from "./kdbx-writer";

vi.mock("../src/util/gunzip-bounded", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/util/gunzip-bounded")>();
  return { ...original, gunzipBounded: vi.fn(original.gunzipBounded) };
});

const fixture = (name: string) =>
  new Uint8Array(readFileSync(join(import.meta.dirname, "fixtures/kdbx", name)));
const demoKey = fixture("kdbxweb-demo.key");

/** Where the value of header field `id` starts, and the header's end (KDBX 3: u16 sizes, 4: u32). */
function headerField(file: Uint8Array, id: number) {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const major = view.getUint16(10, true);
  let at = 12;
  let found = -1;
  for (;;) {
    const fieldId = file[at]!;
    const size = major === 3 ? view.getUint16(at + 1, true) : view.getUint32(at + 1, true);
    const start = at + (major === 3 ? 3 : 5);
    if (fieldId === id) found = start;
    at = start + size;
    if (fieldId === 0) return { start: found, headerEnd: at };
  }
}

/** Where the value of `name` starts in a KDBX 4 KDF parameters dictionary (field 11). */
function kdfParameter(file: Uint8Array, name: string) {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let at = headerField(file, 11).start + 2;
  for (;;) {
    const keyLength = view.getInt32(at + 1, true);
    const key = new TextDecoder().decode(file.subarray(at + 5, at + 5 + keyLength));
    const valueAt = at + 5 + keyLength + 4;
    if (key === name) return { view, at: valueAt };
    at = valueAt + view.getInt32(at + 5 + keyLength, true);
  }
}

/** Recompute the KDBX 4 header hash after editing the header. */
function rehash(file: Uint8Array) {
  const { headerEnd } = headerField(file, 0);
  file.set(sha256(file.subarray(0, headerEnd)), headerEnd);
}

const protectedValues = (xml: string) =>
  [...xml.matchAll(/<Value ProtectInMemory="True">([^<]*)<\/Value>/g)].map((m) => m[1]);

describe("openKdbx", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens a KeePassXC database, values escaped", async () => {
    const xml = await openKdbx(fixture("keepassxc.kdbx"), { password: "correct horse" });

    expect(xml).toMatch(/^<\?xml/);
    expect(xml).toContain("<Value>alice@example.com</Value>");
    expect(protectedValues(xml)).toEqual(["second-pass", "hunter2 &amp; &lt;ok&gt;"]);
    expect(xml).not.toContain('Protected="True"');
  });

  it.each<[string, KdbxCredentials]>([
    ["kdbxweb-demo.kdbx", { password: "demo", keyFile: demoKey }],
    ["kdbxweb-AesChaCha.kdbx", { password: "demo", keyFile: demoKey }],
    ["kdbxweb-Argon2.kdbx", { password: "demo", keyFile: demoKey }],
    ["kdbxweb-Argon2id.kdbx", { password: "demo", keyFile: demoKey }],
    ["kdbxweb-Key32.kdbx", { password: "test", keyFile: fixture("kdbxweb-Key32.key") }],
    ["kdbxweb-Key64.kdbx", { password: "test", keyFile: fixture("kdbxweb-Key64.key") }],
    ["kdbxweb-binkey.kdbx", { password: "test", keyFile: fixture("kdbxweb-binkey.key") }],
    ["keyfile-v2.kdbx", { keyFile: fixture("keyfile-v2.keyx") }],
  ])("opens %s", async (name, credentials) => {
    const xml = await openKdbx(fixture(name), credentials);

    expect(xml).toContain("<KeePassFile>");
    expect(xml).toMatch(/<\/KeePassFile>\s*$/);
  });

  it("decrypts every protected value in document order (KDBX 3.1, Salsa20)", async () => {
    const xml = await openKdbx(fixture("kdbxweb-demo.kdbx"), {
      password: "demo",
      keyFile: demoKey,
    });

    expect(protectedValues(xml)).toEqual([
      "Password",
      "Password",
      "12345",
      "protected val",
      "mypass",
      "protected val",
      "pass",
      "mlrb0P6yZV743YeMfy7P",
    ]);
  });

  it("derives Argon2 through the given function, with the variant", async () => {
    const argon2 = vi.fn<KdbxArgon2>((password, salt, { variant, ...opts }) =>
      argon2Async(variant, password, salt, opts),
    );
    await openKdbx(fixture("kdbxweb-Argon2.kdbx"), { password: "demo", keyFile: demoKey }, argon2);
    await openKdbx(
      fixture("kdbxweb-Argon2id.kdbx"),
      { password: "demo", keyFile: demoKey },
      argon2,
    );

    expect(argon2.mock.calls.map(([, , params]) => params.variant)).toEqual([
      "argon2d",
      "argon2id",
    ]);
    expect(argon2.mock.calls[0]![0]).toHaveLength(32);
  });

  it("runs AES-KDF on @noble without WebCrypto", async () => {
    vi.stubGlobal("crypto", undefined);
    const xml = await openKdbx(fixture("kdbxweb-demo.kdbx"), {
      password: "demo",
      keyFile: demoKey,
    });

    expect(protectedValues(xml)[0]).toBe("Password");
  });

  it.each<[string, string, KdbxCredentials]>([
    ["KDBX 3.1", "kdbxweb-demo.kdbx", { password: "wrong", keyFile: demoKey }],
    ["KDBX 3.1 without the key file", "kdbxweb-demo.kdbx", { password: "demo" }],
    ["KDBX 4", "keepassxc.kdbx", { password: "correct horse!" }],
    ["KDBX 4 with Argon2", "kdbxweb-Argon2.kdbx", { password: "demo" }],
    ["no password and no key file", "keepassxc.kdbx", {}],
  ])("refuses a wrong key: %s", async (_name, file, credentials) => {
    await expect(openKdbx(fixture(file), credentials)).rejects.toBeInstanceOf(KdbxInvalidKeyError);
  });

  it.each([
    ["check hash doesn't match", (text: string) => text.replace(/Hash="\w+"/, 'Hash="00000000"')],
    ["data isn't hex", (text: string) => text.replace(/E0F69F62/, "XYZ")],
  ])("refuses a v2 key file whose %s", async (_name, change) => {
    const keyFile = new TextEncoder().encode(
      change(new TextDecoder().decode(fixture("keyfile-v2.keyx"))),
    );

    await expect(openKdbx(fixture("keyfile-v2.kdbx"), { keyFile })).rejects.toBeInstanceOf(
      KdbxInvalidKeyError,
    );
  });

  it("refuses what isn't a KDBX 3 or 4 database", async () => {
    const kdbx2 = fixture("kdbxweb-demo.kdbx");
    kdbx2[10] = 2;

    expect(isKdbx(new TextEncoder().encode("<KeePassFile>"))).toBe(false);
    await expect(openKdbx(new Uint8Array(16), { password: "" })).rejects.toBeInstanceOf(
      KdbxUnsupportedError,
    );
    await expect(openKdbx(kdbx2, { password: "demo" })).rejects.toThrow("KDBX 2");
  });

  it("refuses another cipher (Twofish)", async () => {
    const file = fixture("kdbxweb-demo.kdbx");
    // The cipher id is the first header field: id, u16 size, 16 bytes.
    file.set([0xad, 0x68, 0xf2, 0x9f], 15);

    await expectUnsupported(openKdbx(file, { password: "demo", keyFile: demoKey }), "cipher");
  });

  it("refuses AES-KDF rounds past the cap before deriving", async () => {
    const file = fixture("kdbxweb-demo.kdbx");
    const { start } = headerField(file, 6);
    new DataView(file.buffer).setBigUint64(start, BigInt(KDBX_LIMITS.aesKdfRounds + 1), true);

    await expect(openKdbx(file, { password: "demo", keyFile: demoKey })).rejects.toThrow(
      "AES-KDF rounds",
    );
  });

  it.each([
    ["memory", "M", 8n * 1024n ** 3n],
    ["memory × iterations", "I", BigInt(KDBX_LIMITS.argon2Work)],
  ])("refuses Argon2 %s past the cap before deriving", async (_name, parameter, value) => {
    const file = fixture("kdbxweb-Argon2.kdbx");
    const { view, at } = kdfParameter(file, parameter);
    view.setBigUint64(at, value, true);
    rehash(file);
    const argon2 = vi.fn<KdbxArgon2>();

    await expect(
      openKdbx(file, { password: "demo", keyFile: demoKey }, argon2),
    ).rejects.toBeInstanceOf(KdbxUnsupportedError);
    expect(argon2).not.toHaveBeenCalled();
  });

  it("refuses Argon2 parallelism past the cap", async () => {
    const file = fixture("kdbxweb-Argon2id.kdbx");
    const { view, at } = kdfParameter(file, "P");
    view.setUint32(at, KDBX_LIMITS.argon2Parallelism + 1, true);
    rehash(file);

    await expect(openKdbx(file, { password: "demo", keyFile: demoKey })).rejects.toBeInstanceOf(
      KdbxUnsupportedError,
    );
  });

  it("checks the KDBX 3.1 header against the XML's HeaderHash", async () => {
    const file = fixture("kdbxweb-demo.kdbx");
    // The minor version: covered by the hash, read by nothing else.
    file[8]! ^= 1;

    await expect(openKdbx(file, { password: "demo", keyFile: demoKey })).rejects.toThrow(
      "KDBX header damaged",
    );
  });

  it("tells a damaged file from a wrong key", async () => {
    const kdbx3 = fixture("keepassxc.kdbx");
    kdbx3[kdbx3.length >> 1]! ^= 1;
    const kdbx4Header = fixture("kdbxweb-Argon2.kdbx");
    kdbx4Header[50]! ^= 1;
    const kdbx4Block = fixture("kdbxweb-Argon2.kdbx");
    kdbx4Block[kdbx4Block.length >> 1]! ^= 1;
    const truncated = fixture("kdbxweb-Argon2.kdbx").subarray(0, 300);
    const kdbx3Truncated = fixture("keepassxc.kdbx").subarray(0, -5);

    for (const file of [kdbx3, kdbx4Header, kdbx4Block, truncated, kdbx3Truncated]) {
      const fromKeePassXc = file === kdbx3 || file === kdbx3Truncated;
      const password = fromKeePassXc ? "correct horse" : "demo";
      const error = await openKdbx(file, {
        password,
        keyFile: fromKeePassXc ? undefined : demoKey,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(KdbxInvalidKeyError);
      expect(error).not.toBeInstanceOf(KdbxUnsupportedError);
    }
    // Five real key derivations (Argon2 / AES-KDF): too slow for the 5s default on CI.
  }, 60_000);
});

/** The error `promise` rejects with. */
const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => expect.unreachable("opened"),
    (e: unknown) => e as Error,
  );

async function expectUnsupported(promise: Promise<unknown>, what: string) {
  const error = await rejection(promise);
  expect(error).toBeInstanceOf(KdbxUnsupportedError);
  expect(error.message).toBe(`KdbxUnsupportedError: ${what}`);
}

/** A damaged file: a plain `Error`, neither a wrong key nor an unsupported format. */
async function expectDamaged(promise: Promise<unknown>, message: string) {
  const error = await rejection(promise);
  expect(error).not.toBeInstanceOf(KdbxInvalidKeyError);
  expect(error).not.toBeInstanceOf(KdbxUnsupportedError);
  expect(error.message).toBe(message);
}

const keePassXml = (meta: string, root: string) =>
  `<?xml version="1.0" encoding="utf-8"?><KeePassFile><Meta>${meta}</Meta><Root>${root}</Root></KeePassFile>`;
const password = (value: string) =>
  `<String><Key>Password</Key><Value Protected="True">{{p:${value}}}</Value></String>`;
const simpleXml = keePassXml("", password("s3cret"));

const stubArgon2 = () => vi.fn<KdbxArgon2>(async () => ARGON2_OUTPUT);
const open = (
  spec: KdbxSpec,
  credentials: KdbxCredentials = { password: "pw" },
  argon2 = stubArgon2(),
) => openKdbx(writeKdbx(spec).file, credentials, argon2);
const argon2File = (entries: Record<string, Uint8Array | undefined>) =>
  writeKdbx({ xml: simpleXml, kdf: { type: "argon2", entries } }).file;

describe("openKdbx on crafted files", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each<[string, KdbxSpec]>([
    ["KDBX 3.1, AES, Salsa20", { major: 3, xml: simpleXml }],
    ["KDBX 3.1, compressed", { major: 3, compress: true, xml: simpleXml }],
    ["KDBX 4, ChaCha20 cipher and stream", { xml: simpleXml }],
    ["KDBX 4, AES cipher, compressed", { cipher: "aes", compress: true, xml: simpleXml }],
    ["KDBX 4, Salsa20 stream", { stream: STREAM.salsa20, xml: simpleXml }],
    ["KDBX 4, no inner stream", { stream: STREAM.none, xml: simpleXml }],
    [
      "KDBX 4, AES-KDF (KDBX 4 id)",
      { kdf: { type: "aes", uuid: KDF_UUID.aesKdbx4 }, xml: simpleXml },
    ],
    [
      "KDBX 4, AES-KDF (KDBX 3 id)",
      { kdf: { type: "aes", uuid: KDF_UUID.aesKdbx3 }, xml: simpleXml },
    ],
    [
      "KDBX 3.1, AES-KDF with 0 rounds",
      { major: 3, kdf: { type: "aes", rounds: 0 }, xml: simpleXml },
    ],
    ["KDBX 4, Argon2d", { kdf: { type: "argon2" }, xml: simpleXml }],
  ])("opens %s", async (_name, spec) => {
    const xml = await open(spec);

    expect(xml).toBe(
      keePassXml(
        "",
        '<String><Key>Password</Key><Value ProtectInMemory="True">s3cret</Value></String>',
      ),
    );
  });

  it("refuses an inner stream it doesn't know", async () => {
    await expectUnsupported(open({ stream: 4, xml: simpleXml }), "inner stream");
  });

  it("names the missing header field", async () => {
    await expectDamaged(
      open({ xml: simpleXml, fields: { 7: null } }),
      "KDBX header field 7 missing",
    );
  });

  describe("composite key", () => {
    const keyPart = sha256(new TextEncoder().encode("key file part"));
    const file = writeKdbx({ keyFilePart: keyPart, xml: simpleXml }).file;
    const text = (s: string) => new TextEncoder().encode(s);
    const v2Hash = bytesToHex(sha256(keyPart).subarray(0, 4)).toUpperCase();
    const v2Data = bytesToHex(keyPart)
      .toUpperCase()
      .replace(/(.{8})/g, "$1 ");

    it.each<[string, Uint8Array]>([
      ["32 raw bytes", keyPart],
      ["64 hex characters", text(bytesToHex(keyPart))],
      [
        "XML v1 with attributes and the base64 on its own line",
        text(
          `<?xml version="1.0"?>\n<KeyFile xmlns:xsi="x">\n<Meta><Version>1.00</Version></Meta>\n<Key><Data>\n  ${toBase64(keyPart)}\n</Data></Key></KeyFile>`,
        ),
      ],
      [
        "XML without a version (v1)",
        text(`<KeyFile><Key><Data>${toBase64(keyPart)}</Data></Key></KeyFile>`),
      ],
      [
        "XML of an unknown version, read as v1",
        text(
          `<KeyFile><Meta><Version>20</Version></Meta><Key><Data>${toBase64(keyPart)}</Data></Key></KeyFile>`,
        ),
      ],
      [
        "XML v2, spaced hex and hash",
        text(
          `<KeyFile>\n<Meta><Version>2.0</Version></Meta><Key><Data  Hash="${v2Hash}" >\n  ${v2Data}\n</Data></Key></KeyFile>`,
        ),
      ],
    ])("reads a key file of %s", async (_name, keyFile) => {
      await expect(openKdbx(file, { keyFile })).resolves.toContain(">s3cret<");
    });

    it("hashes any other key file, 64 bytes that aren't hex included", async () => {
      const keyFile = text("z".repeat(64));
      const hashed = writeKdbx({ keyFilePart: sha256(keyFile), xml: simpleXml }).file;

      await expect(openKdbx(hashed, { keyFile })).resolves.toContain(">s3cret<");
    });

    it("hashes 64 hex characters that aren't the whole file (after a BOM)", async () => {
      const keyFile = new Uint8Array([0xef, 0xbb, 0xbf, ...text(bytesToHex(keyPart))]);
      const hashed = writeKdbx({ keyFilePart: sha256(keyFile), xml: simpleXml }).file;

      await expect(openKdbx(hashed, { keyFile })).resolves.toContain(">s3cret<");
    });

    it("refuses a v2 key file with an odd number of hex digits", async () => {
      const keyFile = text(
        `<KeyFile><Meta><Version>2.0</Version></Meta><Key><Data>${bytesToHex(keyPart)}A</Data></Key></KeyFile>`,
      );

      await expect(openKdbx(file, { keyFile })).rejects.toBeInstanceOf(KdbxInvalidKeyError);
    });

    it("refuses no password and no key file before deriving", async () => {
      const argon2 = stubArgon2();
      const error = await rejection(open({ kdf: { type: "argon2" }, xml: simpleXml }, {}, argon2));

      expect(error).toBeInstanceOf(KdbxInvalidKeyError);
      expect(error.message).toBe("KdbxInvalidKeyError");
      expect(argon2).not.toHaveBeenCalled();
    });
  });

  describe("KDF parameters", () => {
    it("starts AES-KDF at exactly the rounds cap", async () => {
      vi.stubGlobal("crypto", {
        subtle: { importKey: () => Promise.reject(new Error("deriving")) },
      });
      const file = writeKdbx({
        major: 3,
        xml: simpleXml,
        fields: { 6: u64le(KDBX_LIMITS.aesKdfRounds) },
      }).file;

      await expect(openKdbx(file, { password: "pw" })).rejects.toThrow("deriving");
    });

    it("runs AES-KDF on WebCrypto where there is one", async () => {
      const encrypt = vi.spyOn(globalThis.crypto.subtle, "encrypt");

      await expect(open({ major: 3, xml: simpleXml })).resolves.toContain(">s3cret<");
      expect(encrypt).toHaveBeenCalled();
    });

    it("refuses a dictionary of a later major version", async () => {
      const file = writeKdbx({ kdf: { type: "argon2", version: 0x0200 }, xml: simpleXml }).file;

      await expectUnsupported(
        openKdbx(file, { password: "pw" }, stubArgon2()),
        "KDF parameters version",
      );
    });

    it("refuses a negative length", async () => {
      const kdf = new Uint8Array([...u16le(0x0100), 0x42, ...i32le(-1000)]);

      await expectDamaged(open({ xml: simpleXml, fields: { 11: kdf } }), "KDBX truncated");
    });

    it("names a missing parameter", async () => {
      await expectDamaged(
        openKdbx(argon2File({ S: undefined }), { password: "pw" }, stubArgon2()),
        "KDF parameter S missing",
      );
    });

    it("refuses an unknown KDF", async () => {
      await expectUnsupported(
        openKdbx(argon2File({ $UUID: new Uint8Array(16) }), { password: "pw" }, stubArgon2()),
        "KDF",
      );
    });

    it.each<[string, Record<string, Uint8Array>]>([
      ["another version", { V: u32le(0x10) }],
      ["a secret key", { K: new Uint8Array([1]) }],
      ["associated data", { A: new Uint8Array([1]) }],
    ])("refuses Argon2 with %s", async (_name, entries) => {
      const argon2 = stubArgon2();

      await expectUnsupported(
        openKdbx(argon2File(entries), { password: "pw" }, argon2),
        "Argon2 parameters",
      );
      expect(argon2).not.toHaveBeenCalled();
    });

    it("takes an empty secret key and associated data as none", async () => {
      const file = argon2File({ K: new Uint8Array(0), A: new Uint8Array(0) });

      await expect(openKdbx(file, { password: "pw" }, stubArgon2())).resolves.toContain(">s3cret<");
    });

    const argon2Entries = (t: number, memoryBytes: number, p: number) => ({
      I: u64le(t),
      M: u64le(memoryBytes),
      P: u32le(p),
    });
    const KiB = 1024;

    it.each([
      ["the smallest", 1, 8, 1],
      ["the memory cap", 1, KDBX_LIMITS.argon2MemoryKib, 1],
      ["the parallelism cap", 1, 8 * KDBX_LIMITS.argon2Parallelism, KDBX_LIMITS.argon2Parallelism],
      ["the work cap", 16, KDBX_LIMITS.argon2MemoryKib, 1],
    ])("derives Argon2 at %s parameters", async (_name, t, m, p) => {
      const argon2 = stubArgon2();
      await openKdbx(argon2File(argon2Entries(t, m * KiB, p)), { password: "pw" }, argon2);

      expect(argon2).toHaveBeenCalledWith(expect.any(Uint8Array), new Uint8Array(32).fill(5), {
        t,
        m,
        p,
        variant: "argon2d",
      });
    });

    it.each([
      ["no iterations", 0, 8 * KiB, 1],
      ["no lanes", 1, 8 * KiB, 0],
      ["memory not in whole KiB", 1, 8 * KiB + 1, 1],
      ["less than 8 KiB memory per lane", 1, 16 * KiB, 4],
      ["memory past the cap", 1, (KDBX_LIMITS.argon2MemoryKib + 1) * KiB, 1],
      ["lanes past the cap", 1, 1024 * KiB, KDBX_LIMITS.argon2Parallelism + 1],
      ["work past the cap", 17, KDBX_LIMITS.argon2MemoryKib * KiB, 1],
    ])("refuses Argon2 with %s", async (_name, t, memoryBytes, p) => {
      const argon2 = stubArgon2();

      await expectUnsupported(
        openKdbx(argon2File(argon2Entries(t, memoryBytes, p)), { password: "pw" }, argon2),
        "Argon2 parameters",
      );
      expect(argon2).not.toHaveBeenCalled();
    });
  });

  describe("payload", () => {
    it("refuses a database that inflates past the cap", async () => {
      vi.mocked(gunzipBounded).mockImplementationOnce(() => {
        throw new GzipTooLargeError();
      });

      await expectUnsupported(open({ compress: true, xml: simpleXml }), "database size");
    });

    it("reports broken gzip as damage", async () => {
      const error = await rejection(open({ compress: "corrupt", xml: simpleXml }));

      expect(error).not.toBeInstanceOf(KdbxUnsupportedError);
      expect(error).not.toBeInstanceOf(KdbxInvalidKeyError);
    });

    it("refuses KDBX 3.1 start bytes that don't match as a wrong key", async () => {
      const spec = { major: 3, xml: simpleXml, payloadStartBytes: new Uint8Array(32) } as const;

      await expect(open(spec)).rejects.toBeInstanceOf(KdbxInvalidKeyError);
    });

    it("refuses a KDBX 3.1 ciphertext cut short", async () => {
      const { file } = writeKdbx({ major: 3, xml: simpleXml });

      await expectDamaged(
        openKdbx(file.subarray(0, -5), { password: "pw" }),
        "KDBX ciphertext truncated",
      );
    });

    it("refuses a KDBX 3.1 block whose hash doesn't match", async () => {
      await expectDamaged(
        open({ major: 3, xml: simpleXml, badBlockHash: true }),
        "KDBX block hash mismatch",
      );
    });

    it("refuses a KDBX 4 block whose HMAC doesn't match", async () => {
      const { file, payloadAt } = writeKdbx({ xml: simpleXml });
      file[payloadAt]! ^= 1;

      await expectDamaged(openKdbx(file, { password: "pw" }), "KDBX block HMAC mismatch");
    });

    it("refuses a KDBX 4 header that doesn't match its hash", async () => {
      const { file } = writeKdbx({ xml: simpleXml });
      file[8]! ^= 1;

      await expectDamaged(openKdbx(file, { password: "pw" }), "KDBX header damaged");
    });
  });

  describe("KDBX 3.1 HeaderHash", () => {
    const meta = (hash: string) => `<Generator>x</Generator><HeaderHash>${hash}</HeaderHash>`;

    it.each([
      ["a matching one", keePassXml(meta(" {{headerHash}} "), password("s3cret"))],
      ["none", simpleXml],
      [
        "one outside Meta only",
        keePassXml("", `<HeaderHash>AAAA</HeaderHash>${password("s3cret")}`),
      ],
    ])("opens with %s", async (_name, xml) => {
      await expect(open({ major: 3, xml })).resolves.toContain(">s3cret<");
    });

    it("refuses one that isn't base64", async () => {
      await expectDamaged(
        open({ major: 3, xml: keePassXml(meta("!!"), "") }),
        "KDBX header damaged",
      );
    });

    it("isn't checked in KDBX 4 (the header has its own hash)", async () => {
      await expect(open({ xml: keePassXml(meta("AAAA"), password("s3cret")) })).resolves.toContain(
        ">s3cret<",
      );
    });
  });

  it("decrypts protected values whatever their attributes, skipping other elements", async () => {
    const xml = await open({
      xml: keePassXml(
        "",
        [
          '<Binary ID="0" Protected="True">{{p:attachment}}</Binary>',
          '<Value Foo="x" Protected="True" ProtectInMemory="False" Bar="y">{{p:a\x01b<&>}}</Value>',
          '<Value Protected="True">\n  {{p:spaced}}\n</Value>',
        ].join(""),
      ),
    });

    expect(xml).toMatch(/<Binary ID="0" Protected="True">[^<]+<\/Binary>/);
    expect(xml).not.toContain("attachment");
    expect(xml).toContain('<Value Foo="x" Bar="y" ProtectInMemory="True">ab&lt;&amp;&gt;</Value>');
    expect(xml).toContain('<Value ProtectInMemory="True">spaced</Value>');
  });

  it("tells a KDBX signature only when all of it matches", async () => {
    expect(isKdbx(writeKdbx({ xml: simpleXml }).file)).toBe(true);
    expect(isKdbx(new Uint8Array([0x03, 0, 0, 0, 0, 0, 0, 0]))).toBe(false);
    await expectUnsupported(openKdbx(new Uint8Array(16), { password: "" }), "not a KDBX file");
  });
});
