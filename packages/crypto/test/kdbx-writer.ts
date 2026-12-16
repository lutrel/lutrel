import { cbc, ecb } from "@noble/ciphers/aes.js";
import { chacha20 } from "@noble/ciphers/chacha.js";
import { salsa20 } from "@noble/ciphers/salsa.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { concatBytes, hexToBytes } from "@noble/hashes/utils.js";
import { toBase64 } from "@repo/util";
import { gzipSync } from "fflate";

/*
 * Writes small KDBX 3.1 / 4 files for the reader's tests, so each one can bend
 * a single part of the format. Independent of src/kdbx.ts on purpose.
 */

export const KDF_UUID = {
  aesKdbx3: "c9d9f39a628a4460bf740d08c18a4fea",
  aesKdbx4: "7c02bb8279a74ac0927d114a00648238",
  argon2d: "ef636ddf8c29444b91f7a9a403e30a0c",
  argon2id: "9e298b1956db4773b23dfc3ec6f0a1e6",
} as const;
const CIPHER = {
  aes: "31c1f2e6bf714350be5805216afc5aff",
  chacha: "d6038a2b8b6f4cb5a524339a31dbb59a",
};
export const STREAM = { none: 0, salsa20: 2, chacha20: 3 } as const;

/** What a stubbed Argon2 returns: the transformed key of an Argon2 file. */
export const ARGON2_OUTPUT = new Uint8Array(32).fill(7);

export const u16le = (v: number) => {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v, true);
  return b;
};
export const u32le = (v: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v, true);
  return b;
};
export const i32le = (v: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, v, true);
  return b;
};
export const u64le = (v: number | bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(v), true);
  return b;
};
const filled = (length: number, byte: number) => new Uint8Array(length).fill(byte);

type Kdf =
  | { type: "aes"; rounds?: number; uuid?: string }
  /** Entries replace or (undefined) drop the defaults: argon2d, V 0x13, I 2, M 1 MiB, P 1. */
  | { type: "argon2"; entries?: Record<string, Uint8Array | undefined>; version?: number };

export type KdbxSpec = {
  major?: 3 | 4;
  cipher?: keyof typeof CIPHER;
  compress?: boolean | "corrupt";
  stream?: number;
  /** KDBX 4 only (KDBX 3 always derives with AES-KDF). */
  kdf?: Kdf;
  password?: string;
  /** The key file's 32-byte part of the composite key. */
  keyFilePart?: Uint8Array;
  /** `{{p:text}}` becomes `text` protected by the inner stream; `{{headerHash}}` the header's SHA-256. */
  xml: string;
  /** Header fields to replace, or (null) leave out. */
  fields?: Record<number, Uint8Array | null>;
  /** KDBX 3: the start bytes the payload begins with, if not the header's. */
  payloadStartBytes?: Uint8Array;
  /** KDBX 3: store a wrong hash for the first block. */
  badBlockHash?: boolean;
};

function aesKdf(key: Uint8Array, seed: Uint8Array, rounds: number) {
  const halves = [key.slice(0, 16), key.slice(16, 32)].map((half) => {
    let block = half;
    for (let i = 0; i < rounds; i++) block = ecb(seed, { disablePadding: true }).encrypt(block);
    return block;
  });
  return sha256(concatBytes(...halves));
}

function dictionary(entries: Record<string, Uint8Array | undefined>, version: number) {
  const parts: Uint8Array[] = [u16le(version)];
  for (const [name, value] of Object.entries(entries)) {
    if (!value) continue;
    const key = new TextEncoder().encode(name);
    parts.push(new Uint8Array([0x42]), i32le(key.length), key, i32le(value.length), value);
  }
  parts.push(new Uint8Array([0]));
  return concatBytes(...parts);
}

function headerBytes(major: 3 | 4, fields: Map<number, Uint8Array>) {
  const parts: Uint8Array[] = [hexToBytes("03d9a29a67fb4bb5"), u16le(1), u16le(major)];
  for (const [id, value] of [...fields, [0, new TextEncoder().encode("\r\n\r\n")] as const]) {
    parts.push(
      new Uint8Array([id]),
      major === 3 ? u16le(value.length) : u32le(value.length),
      value,
    );
  }
  return concatBytes(...parts);
}

function innerStream(id: number, key: Uint8Array) {
  if (id === STREAM.salsa20)
    return (d: Uint8Array) => salsa20(sha256(key), hexToBytes("e830094b97205d2a"), d);
  if (id === STREAM.chacha20) {
    const hash = sha512(key);
    return (d: Uint8Array) => chacha20(hash.subarray(0, 32), hash.subarray(32, 44), d);
  }
  return (d: Uint8Array) => d;
}

/** Fills in the `{{p:…}}` placeholders with one keystream, in document order. */
function protect(xml: string, stream: (d: Uint8Array) => Uint8Array) {
  const placeholder = /\{\{p:([\s\S]*?)\}\}/g;
  const plains = [...xml.matchAll(placeholder)].map((m) => new TextEncoder().encode(m[1]));
  const cipher = stream(concatBytes(...plains));
  let offset = 0;
  let index = 0;
  return xml.replace(placeholder, () => {
    const length = plains[index++]!.length;
    offset += length;
    return toBase64(cipher.subarray(offset - length, offset));
  });
}

/** A KDBX file per `spec`, and where its payload (KDBX 4: the first block's HMAC) starts. */
export function writeKdbx(spec: KdbxSpec) {
  const major = spec.major ?? 4;
  const cipher = spec.cipher ?? (major === 3 ? "aes" : "chacha");
  const streamId = spec.stream ?? (major === 3 ? STREAM.salsa20 : STREAM.chacha20);
  const streamKey = filled(32, 9);
  const masterSeed = filled(32, 1);
  const iv = filled(cipher === "aes" ? 16 : 12, 2);
  const kdf: Kdf = spec.kdf ?? { type: "aes", rounds: 3 };

  const parts: Uint8Array[] = [];
  if (spec.password !== undefined || !spec.keyFilePart)
    parts.push(sha256(new TextEncoder().encode(spec.password ?? "pw")));
  if (spec.keyFilePart) parts.push(spec.keyFilePart);
  const composite = sha256(concatBytes(...parts));

  const fields = new Map<number, Uint8Array>([
    [2, hexToBytes(CIPHER[cipher])],
    [3, u32le(spec.compress ? 1 : 0)],
    [4, masterSeed],
    [7, iv],
  ]);
  let transformed: Uint8Array;
  const transformSeed = filled(32, 3);
  if (major === 3) {
    const rounds = kdf.type === "aes" ? (kdf.rounds ?? 3) : 3;
    fields.set(5, transformSeed).set(6, u64le(rounds));
    fields.set(8, streamKey).set(9, filled(32, 4)).set(10, u32le(streamId));
    transformed = aesKdf(composite, transformSeed, rounds);
  } else if (kdf.type === "aes") {
    const rounds = kdf.rounds ?? 3;
    const entries = {
      $UUID: hexToBytes(kdf.uuid ?? KDF_UUID.aesKdbx4),
      R: u64le(rounds),
      S: transformSeed,
    };
    fields.set(11, dictionary(entries, 0x0100));
    transformed = aesKdf(composite, transformSeed, rounds);
  } else {
    const entries = {
      $UUID: hexToBytes(KDF_UUID.argon2d),
      S: filled(32, 5),
      V: u32le(0x13),
      I: u64le(2),
      M: u64le(1024 * 1024),
      P: u32le(1),
      ...kdf.entries,
    };
    fields.set(11, dictionary(entries, kdf.version ?? 0x0100));
    transformed = ARGON2_OUTPUT;
  }
  for (const [id, value] of Object.entries(spec.fields ?? {})) {
    if (value) fields.set(Number(id), value);
    else fields.delete(Number(id));
  }

  const header = headerBytes(major, fields);
  const xml = protect(
    spec.xml.replace("{{headerHash}}", toBase64(sha256(header))),
    innerStream(streamId, streamKey),
  );
  const encryptionKey = sha256(concatBytes(masterSeed, transformed));
  const encrypt = (data: Uint8Array) =>
    cipher === "aes" ? cbc(encryptionKey, iv).encrypt(data) : chacha20(encryptionKey, iv, data);
  const compress = (data: Uint8Array) => {
    if (!spec.compress) return data;
    const gz = gzipSync(data);
    if (spec.compress === "corrupt") gz[0] = 0;
    return gz;
  };
  const xmlBytes = new TextEncoder().encode(xml);

  if (major === 3) {
    const payload = compress(xmlBytes);
    const hash = spec.badBlockHash ? new Uint8Array(32) : sha256(payload);
    const blocks = concatBytes(
      u32le(0),
      hash,
      i32le(payload.length),
      payload,
      u32le(1),
      new Uint8Array(32),
      i32le(0),
    );
    const start = spec.payloadStartBytes ?? fields.get(9)!;
    const file = concatBytes(header, encrypt(concatBytes(start, blocks)));
    return { file, payloadAt: header.length };
  }

  const innerHeader = concatBytes(
    new Uint8Array([1]),
    u32le(4),
    u32le(streamId),
    new Uint8Array([2]),
    u32le(streamKey.length),
    streamKey,
    new Uint8Array([0]),
    u32le(0),
  );
  const data = encrypt(compress(concatBytes(innerHeader, xmlBytes)));
  const hmacKey = sha512(concatBytes(masterSeed, transformed, new Uint8Array([1])));
  const blockKey = (index: bigint) => sha512(concatBytes(u64le(index), hmacKey));
  const block = (index: bigint, bytes: Uint8Array) =>
    concatBytes(
      hmac(sha256, blockKey(index), concatBytes(u64le(index), u32le(bytes.length), bytes)),
      i32le(bytes.length),
      bytes,
    );
  const file = concatBytes(
    header,
    sha256(header),
    hmac(sha256, blockKey(0xffff_ffff_ffff_ffffn), header),
    block(0n, data),
    block(1n, new Uint8Array(0)),
  );
  return { file, payloadAt: header.length + 64 };
}
