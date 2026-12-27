import {
  generateMlDsa44Seed,
  mlDsa44Pkcs8,
  mlDsa44PublicKey,
  mlDsa44SeedFromPkcs8,
  mlDsa44Spki,
  signMlDsa44,
  wipe,
} from "@repo/crypto";
import {
  type DecryptedRecord,
  isRecordType,
  MAX_FIELD_LENGTH,
  MAX_TITLE_LENGTH,
  type RecordData,
} from "@repo/schema";
import { fromBase64, toBase64 } from "@repo/util";
import { fromBase64Url, toBase64Url } from "../shared/base64url";
import type { PasskeyAccount } from "../shared/protocol";
import {
  ES256,
  ML_DSA_44,
  type PasskeyAssertion,
  type PasskeyCreateRequest,
  type PasskeyCredential,
  type PasskeyGetRequest,
  passkeyAlgorithm,
} from "../shared/webauthn-bridge";

/** Authenticator data flags (WebAuthn § 6.1). */
export const AUTH_DATA_FLAGS = {
  userPresent: 0x01,
  userVerified: 0x04,
  backupEligible: 0x08,
  backedUp: 0x10,
  attestedCredential: 0x40,
} as const;

// Unlocked and confirmed counts as user verification; a synced vault record is a backed-up credential.
const CREATE_FLAGS =
  AUTH_DATA_FLAGS.userPresent |
  AUTH_DATA_FLAGS.userVerified |
  AUTH_DATA_FLAGS.backupEligible |
  AUTH_DATA_FLAGS.backedUp |
  AUTH_DATA_FLAGS.attestedCredential;

// A sign-in carries no attested credential data; the rest as for create.
const GET_FLAGS =
  AUTH_DATA_FLAGS.userPresent |
  AUTH_DATA_FLAGS.userVerified |
  AUTH_DATA_FLAGS.backupEligible |
  AUTH_DATA_FLAGS.backedUp;

const CREDENTIAL_ID_BYTES = 16;
const MAX_SIGN_COUNT = 0xffff_ffff;
/** "none" attestation: the AAGUID names no authenticator model. */
const AAGUID = new Uint8Array(16);
const TRANSPORTS = ["internal"];

/** The CBOR (RFC 8949) values attestation needs: integers, byte and text strings, maps. */
export type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>;

function head(major: number, length: number): number[] {
  const type = major << 5;
  if (length < 24) return [type | length];
  if (length < 0x100) return [type | 24, length];
  if (length < 0x1_0000) return [type | 25, length >> 8, length & 0xff];
  return [
    type | 26,
    (length >>> 24) & 0xff,
    (length >> 16) & 0xff,
    (length >> 8) & 0xff,
    length & 0xff,
  ];
}

/** CBOR in the order given: callers pass map keys in CTAP2's canonical order. */
export function encodeCbor(value: Cbor): Uint8Array {
  const out: number[] = [];
  const add = (item: Cbor) => {
    if (typeof item === "number") {
      if (!Number.isInteger(item) || Math.abs(item) > 0xffff_ffff)
        throw new Error("CBOR: integers up to 32 bits only");
      out.push(...(item >= 0 ? head(0, item) : head(1, -1 - item)));
    } else if (typeof item === "string") {
      const bytes = new TextEncoder().encode(item);
      out.push(...head(3, bytes.length), ...bytes);
    } else if (item instanceof Uint8Array) {
      out.push(...head(2, item.length), ...item);
    } else {
      out.push(...head(5, item.size));
      for (const [key, entry] of item) {
        add(key);
        add(entry);
      }
    }
  };
  add(value);
  return Uint8Array.from(out);
}

/** The COSE_Key (RFC 9053) of an uncompressed P-256 point (`0x04 || x || y`), for ES256. */
export function es256CoseKey(point: Uint8Array): Uint8Array {
  if (point.length !== 65 || point[0] !== 0x04) throw new Error("Not an uncompressed P-256 point");
  return encodeCbor(
    new Map<Cbor, Cbor>([
      [1, 2],
      [3, ES256],
      [-1, 1],
      [-2, point.slice(1, 33)],
      [-3, point.slice(33)],
    ]),
  );
}

/** COSE key type AKP (RFC 9964): a key of one byte string, `pub` (label -1). */
const COSE_KTY_AKP = 7;

/** The COSE_Key (RFC 9964) of a raw ML-DSA-44 public key. */
export function mlDsa44CoseKey(publicKey: Uint8Array): Uint8Array {
  return encodeCbor(
    new Map<Cbor, Cbor>([
      [1, COSE_KTY_AKP],
      [3, ML_DSA_44],
      [-1, publicKey],
    ]),
  );
}

/** Authenticator data (WebAuthn § 6.1), with the attested credential data when one is made. */
export function authenticatorData(
  rpIdHash: Uint8Array,
  flags: number,
  signCount: number,
  attested?: { credentialId: Uint8Array; coseKey: Uint8Array },
): Uint8Array {
  const count = [
    (signCount >>> 24) & 0xff,
    (signCount >> 16) & 0xff,
    (signCount >> 8) & 0xff,
    signCount & 0xff,
  ];
  const parts = [...rpIdHash, flags, ...count];
  if (attested) {
    const { credentialId, coseKey } = attested;
    parts.push(...AAGUID, credentialId.length >> 8, credentialId.length & 0xff);
    parts.push(...credentialId, ...coseKey);
  }
  return Uint8Array.from(parts);
}

const sha256 = async (bytes: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));

const canonicalId = (id: string) => {
  const bytes = fromBase64Url(id);
  return bytes ? toBase64Url(bytes) : id;
};

/** Whether the vault holds one of the request's excluded credentials for its rpId. */
export function holdsExcluded(
  records: readonly DecryptedRecord[],
  rpId: string,
  excludeCredentials: readonly string[],
): boolean {
  const excluded = new Set(excludeCredentials.map(canonicalId));
  return records.some(
    (record) =>
      isRecordType(record, "passkey") &&
      record.rpId === rpId &&
      record.credentialId !== undefined &&
      excluded.has(canonicalId(record.credentialId)),
  );
}

/** A passkey the provider made: the record to save and what the page gets. */
export type NewPasskey = { record: RecordData; credential: PasskeyCredential };

const limited = (text: string, max: number) => text.trim().slice(0, max);

/** A new key pair as a passkey holds it: the COSE key to attest, SPKI and the PKCS8 private key. */
type PasskeyKeys = { coseKey: Uint8Array; spki: Uint8Array; privateKey: string };

async function es256Keys(): Promise<PasskeyKeys> {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const point = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keys.privateKey));
  const privateKey = toBase64(pkcs8);
  wipe(pkcs8);
  return { coseKey: es256CoseKey(point), spki, privateKey };
}

function mlDsa44Keys(): PasskeyKeys {
  const seed = generateMlDsa44Seed();
  const pkcs8 = mlDsa44Pkcs8(seed);
  try {
    const publicKey = mlDsa44PublicKey(seed);
    return {
      coseKey: mlDsa44CoseKey(publicKey),
      spki: mlDsa44Spki(publicKey),
      privateKey: toBase64(pkcs8),
    };
  } finally {
    wipe(seed);
    wipe(pkcs8);
  }
}

/**
 * A new discoverable credential for `rpId` and the page at `origin`, with "none" attestation:
 * ML-DSA-44 when the request lists it, else ES256 (`passkeyAlgorithm`). The key pair, its
 * `passkey` record (PKCS8 private key and its algorithm) and the page's response. Only for a
 * request the background checked (`passkeyRpId`, `servesPasskeyRequest`).
 */
export async function createPasskey(
  { request, rpId, origin }: { request: PasskeyCreateRequest; rpId: string; origin: string },
  now = new Date(),
): Promise<NewPasskey> {
  const algorithm = passkeyAlgorithm(request.algorithms);
  if (algorithm === undefined) throw new Error("The request lists no algorithm the provider makes");
  const { coseKey, spki, privateKey } = algorithm === ML_DSA_44 ? mlDsa44Keys() : await es256Keys();
  const credentialId = crypto.getRandomValues(new Uint8Array(CREDENTIAL_ID_BYTES));
  const authData = authenticatorData(
    await sha256(new TextEncoder().encode(rpId)),
    CREATE_FLAGS,
    0,
    { credentialId, coseKey },
  );
  const challenge = toBase64Url(fromBase64Url(request.challenge) ?? new Uint8Array());
  // Same-origin frames only (the background sends cross-origin ones to the browser): crossOrigin is false.
  const clientData = { type: "webauthn.create", challenge, origin, crossOrigin: false };
  const attestationObject = encodeCbor(
    new Map<Cbor, Cbor>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", authData],
    ]),
  );
  const id = toBase64Url(credentialId);
  const userName = limited(request.userName, MAX_FIELD_LENGTH);
  const displayName = limited(request.userDisplayName, MAX_FIELD_LENGTH);
  const record: RecordData = {
    type: "passkey",
    title: limited(request.rpName, MAX_TITLE_LENGTH) || rpId,
    rpId,
    credentialId: id,
    userHandle: request.userId,
    ...(userName && { userName }),
    ...(displayName && { displayName }),
    privateKey,
    algorithm,
    signCount: 0,
    credentialCreatedAt: now.toISOString(),
  };
  return {
    record,
    credential: {
      credentialId: id,
      clientDataJSON: toBase64Url(new TextEncoder().encode(JSON.stringify(clientData))),
      attestationObject: toBase64Url(attestationObject),
      authenticatorData: toBase64Url(authData),
      publicKey: toBase64Url(spki),
      algorithm,
      transports: [...TRANSPORTS],
    },
  };
}

/** A passkey record the provider can sign with. */
export type SigningPasskey = DecryptedRecord & {
  type: "passkey";
  rpId: string;
  credentialId: string;
  privateKey: string;
};

/** The seed of an ML-DSA-44 key in PKCS8 (base64); undefined for any other key. */
function mlDsa44Seed(privateKey: string): Uint8Array | undefined {
  let pkcs8: Uint8Array;
  try {
    pkcs8 = fromBase64(privateKey);
  } catch {
    return undefined;
  }
  const seed = mlDsa44SeedFromPkcs8(pkcs8);
  wipe(pkcs8);
  return seed;
}

/**
 * The algorithm a passkey signs with: the record's. Without one an ES256 key, or ML-DSA-44 when
 * the key is one: an app version from before `algorithm` drops the field when it edits the record.
 */
export function passkeyAlgorithmOf(passkey: { algorithm?: number; privateKey: string }): number {
  if (passkey.algorithm !== undefined) return passkey.algorithm;
  const seed = mlDsa44Seed(passkey.privateKey);
  if (!seed) return ES256;
  wipe(seed);
  return ML_DSA_44;
}

const SIGNING_ALGORITHMS = new Set([ES256, ML_DSA_44]);

// A passkey of an algorithm this version doesn't know (a newer one made it) is left alone.
const canSign = (record: DecryptedRecord): record is SigningPasskey =>
  isRecordType(record, "passkey") &&
  record.rpId !== undefined &&
  record.credentialId !== undefined &&
  record.privateKey !== undefined &&
  SIGNING_ALGORITHMS.has(passkeyAlgorithmOf(record as SigningPasskey));

/**
 * The vault's passkeys for exactly `rpId` (never one of a domain above or below it: each was made
 * for the rpId its page named), limited to `allowCredentials` when the page gave any.
 */
export function passkeysFor(
  records: readonly DecryptedRecord[],
  rpId: string,
  allowCredentials: readonly string[],
): SigningPasskey[] {
  const allowed = new Set(allowCredentials.map(canonicalId));
  return records.filter(
    (record): record is SigningPasskey =>
      canSign(record) &&
      record.rpId === rpId &&
      (allowed.size === 0 || allowed.has(canonicalId(record.credentialId))),
  );
}

/** A passkey as the prompt lists it: the account, never a key. */
export function passkeyAccount(record: SigningPasskey): PasskeyAccount {
  return {
    credentialId: record.credentialId,
    title: record.title,
    ...(record.userName && { userName: record.userName }),
    ...(record.displayName && { displayName: record.displayName }),
  };
}

/** One DER INTEGER of an unsigned big-endian value: no leading zeros, a 0x00 before a high bit. */
function derInteger(bytes: Uint8Array): number[] {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  const value = Array.from(bytes.subarray(start));
  if ((value[0] ?? 0) & 0x80) value.unshift(0);
  return [0x02, value.length, ...value];
}

/** WebCrypto's ECDSA signature (`r || s`, IEEE P1363) as the DER sequence WebAuthn's ES256 wants. */
export function derSignature(raw: Uint8Array): Uint8Array {
  const half = raw.length / 2;
  const r = derInteger(raw.slice(0, half));
  const s = derInteger(raw.slice(half));
  return Uint8Array.from([0x30, r.length + s.length, ...r, ...s]);
}

/** A signed sign-in and the record's new sign count and last use, to save before the page gets it. */
export type SignedPasskey = { assertion: PasskeyAssertion; signCount: number; lastUsedAt: string };

async function signEs256(privateKey: string, signed: Uint8Array): Promise<Uint8Array> {
  const pkcs8 = fromBase64(privateKey);
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      pkcs8 as BufferSource,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
  } finally {
    wipe(pkcs8);
  }
  const raw = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, signed as BufferSource),
  );
  return derSignature(raw);
}

function signMlDsa44Passkey(privateKey: string, signed: Uint8Array): Uint8Array {
  const seed = mlDsa44Seed(privateKey);
  if (!seed) throw new Error("Not an ML-DSA-44 key");
  try {
    return signMlDsa44(seed, signed);
  } finally {
    wipe(seed);
  }
}

/**
 * The assertion of `passkey` for the page at `origin`: authenticator data (rpId hash; UP, UV,
 * BE, BS; the record's sign count plus one) and the signature over it and the client data hash,
 * with the record's algorithm (`passkeyAlgorithmOf`: ES256 DER-encoded, ML-DSA-44 raw). Only for a
 * request the background checked (`passkeyRpId`) and a passkey of `passkeysFor`.
 */
export async function signPasskey(
  {
    request,
    origin,
    passkey,
  }: { request: PasskeyGetRequest; origin: string; passkey: SigningPasskey },
  now = new Date(),
): Promise<SignedPasskey> {
  const algorithm = passkeyAlgorithmOf(passkey);
  if (!SIGNING_ALGORITHMS.has(algorithm)) throw new Error(`Unknown passkey algorithm ${algorithm}`);
  const signCount = Math.min((passkey.signCount ?? 0) + 1, MAX_SIGN_COUNT);
  const authData = authenticatorData(
    await sha256(new TextEncoder().encode(passkey.rpId)),
    GET_FLAGS,
    signCount,
  );
  const challenge = toBase64Url(fromBase64Url(request.challenge) ?? new Uint8Array());
  // Same-origin frames only, as for create.
  const clientData = { type: "webauthn.get", challenge, origin, crossOrigin: false };
  const clientDataJSON = new TextEncoder().encode(JSON.stringify(clientData));
  const signed = Uint8Array.from([...authData, ...(await sha256(clientDataJSON))]);
  const signature =
    algorithm === ML_DSA_44
      ? signMlDsa44Passkey(passkey.privateKey, signed)
      : await signEs256(passkey.privateKey, signed);
  const userHandle = passkey.userHandle && fromBase64Url(passkey.userHandle);
  return {
    assertion: {
      credentialId: canonicalId(passkey.credentialId),
      clientDataJSON: toBase64Url(clientDataJSON),
      authenticatorData: toBase64Url(authData),
      signature: toBase64Url(signature),
      ...(userHandle && userHandle.length > 0 && { userHandle: toBase64Url(userHandle) }),
    },
    signCount,
    lastUsedAt: now.toISOString(),
  };
}
