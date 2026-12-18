import { generateMlDsa44Seed, mlDsa44Pkcs8 } from "@repo/crypto";
import type { DecryptedRecord } from "@repo/schema";
import { fromBase64, toBase64 } from "@repo/util";
import { describe, expect, it } from "vitest";
import { fromBase64Url, toBase64Url } from "../shared/base64url";
import type { PasskeyCreateRequest, PasskeyGetRequest } from "../shared/webauthn-bridge";
import {
  AUTH_DATA_FLAGS,
  authenticatorData,
  type Cbor,
  createPasskey,
  derSignature,
  encodeCbor,
  holdsExcluded,
  passkeyAccount,
  passkeyAlgorithmOf,
  passkeysFor,
  type SigningPasskey,
  signPasskey,
} from "./passkeys";

/** A CBOR reader for what the attestation holds: ints, byte and text strings, maps. */
function decodeCbor(bytes: Uint8Array): Cbor {
  let at = 0;
  const length = (info: number) => {
    if (info < 24) return info;
    const size = ({ 24: 1, 25: 2, 26: 4 } as Record<number, number>)[info];
    if (!size) throw new Error(`Unsupported length ${info}`);
    let value = 0;
    for (let i = 0; i < size; i++) value = value * 256 + (bytes[at++] ?? 0);
    return value;
  };
  const read = (): Cbor => {
    const first = bytes[at++] ?? 0;
    const major = first >> 5;
    const n = length(first & 31);
    if (major === 0) return n;
    if (major === 1) return -1 - n;
    if (major === 2 || major === 3) {
      const slice = bytes.slice(at, at + n);
      at += n;
      return major === 2 ? slice : new TextDecoder().decode(slice);
    }
    if (major !== 5) throw new Error(`Unsupported major type ${major}`);
    const map = new Map<Cbor, Cbor>();
    for (let i = 0; i < n; i++) map.set(read(), read());
    return map;
  };
  const value = read();
  expect(at).toBe(bytes.length);
  return value;
}

const REQUEST: PasskeyCreateRequest = {
  rpId: "example.com",
  rpName: "Example",
  userId: toBase64Url(new TextEncoder().encode("user-1")),
  userName: "alice@example.com",
  userDisplayName: "Alice",
  challenge: toBase64Url(new Uint8Array(32).fill(7)),
  algorithms: [-7, -257],
  residentKey: "required",
  excludeCredentials: [],
  credProps: false,
};

const bytes = (b64url: string) => fromBase64Url(b64url) ?? new Uint8Array();
const sha256 = async (text: string) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

function passkeyRecord(fields: Record<string, unknown>): DecryptedRecord {
  return {
    recordId: "pk",
    vaultId: "v1",
    version: 1,
    schemaVersion: 1,
    clientUpdatedAt: "2026-09-01T10:00:00.000Z",
    created_at: null,
    firstCreatedAt: null,
    type: "passkey",
    title: "Example",
    ...fields,
  } as DecryptedRecord;
}

describe("encodeCbor", () => {
  it("encodes integers, strings, bytes and maps as RFC 8949 does", () => {
    expect([...encodeCbor(0)]).toEqual([0x00]);
    expect([...encodeCbor(23)]).toEqual([0x17]);
    expect([...encodeCbor(24)]).toEqual([0x18, 0x18]);
    expect([...encodeCbor(1000)]).toEqual([0x19, 0x03, 0xe8]);
    expect([...encodeCbor(-1)]).toEqual([0x20]);
    expect([...encodeCbor(-7)]).toEqual([0x26]);
    expect([...encodeCbor("fmt")]).toEqual([0x63, 0x66, 0x6d, 0x74]);
    expect([...encodeCbor(new Uint8Array([1, 2]))]).toEqual([0x42, 1, 2]);
    expect([...encodeCbor(new Map([[1, 2]]))]).toEqual([0xa1, 0x01, 0x02]);
  });
});

describe("authenticatorData", () => {
  it("is the rpId hash, the flags and a big-endian sign count", () => {
    const data = authenticatorData(new Uint8Array(32).fill(1), 0x05, 0x01020304);
    expect(data.length).toBe(37);
    expect(data.slice(32)).toEqual(new Uint8Array([0x05, 1, 2, 3, 4]));
  });
});

describe("createPasskey", () => {
  it("builds a none attestation with the rpId hash, the flags and the ES256 COSE key", async () => {
    const { credential } = await createPasskey({
      request: REQUEST,
      rpId: "example.com",
      origin: "https://login.example.com",
    });

    const attestation = decodeCbor(bytes(credential.attestationObject)) as Map<Cbor, Cbor>;
    expect([...attestation.keys()]).toEqual(["fmt", "attStmt", "authData"]);
    expect(attestation.get("fmt")).toBe("none");
    expect(attestation.get("attStmt")).toEqual(new Map());
    const authData = attestation.get("authData") as Uint8Array;
    expect(authData).toEqual(bytes(credential.authenticatorData));

    expect(authData.slice(0, 32)).toEqual(await sha256("example.com"));
    expect(authData[32]).toBe(
      AUTH_DATA_FLAGS.userPresent |
        AUTH_DATA_FLAGS.userVerified |
        AUTH_DATA_FLAGS.backupEligible |
        AUTH_DATA_FLAGS.backedUp |
        AUTH_DATA_FLAGS.attestedCredential,
    );
    expect(authData.slice(33, 37)).toEqual(new Uint8Array(4));
    expect(authData.slice(37, 53)).toEqual(new Uint8Array(16));
    const idLength = ((authData[53] ?? 0) << 8) | (authData[54] ?? 0);
    expect(idLength).toBe(16);
    expect(toBase64Url(authData.slice(55, 55 + idLength))).toBe(credential.credentialId);

    const coseKey = decodeCbor(authData.slice(55 + idLength)) as Map<Cbor, Cbor>;
    expect([...coseKey.keys()]).toEqual([1, 3, -1, -2, -3]);
    expect(coseKey.get(1)).toBe(2);
    expect(coseKey.get(3)).toBe(-7);
    expect(coseKey.get(-1)).toBe(1);
    const spki = await crypto.subtle.importKey(
      "spki",
      bytes(credential.publicKey) as BufferSource,
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["verify"],
    );
    const point = new Uint8Array(await crypto.subtle.exportKey("raw", spki));
    expect(coseKey.get(-2)).toEqual(point.slice(1, 33));
    expect(coseKey.get(-3)).toEqual(point.slice(33));
    expect(credential.algorithm).toBe(-7);
  });

  it("puts the frame's origin, the challenge and the create type in the client data", async () => {
    const { credential } = await createPasskey({
      request: REQUEST,
      rpId: "example.com",
      origin: "https://login.example.com",
    });

    const clientData = JSON.parse(new TextDecoder().decode(bytes(credential.clientDataJSON)));
    expect(clientData).toEqual({
      type: "webauthn.create",
      challenge: REQUEST.challenge,
      origin: "https://login.example.com",
      crossOrigin: false,
    });
  });

  it("saves the private key that signs for the attested public key, and no key in the response", async () => {
    const now = new Date("2026-12-12T10:00:00.000Z");
    const { record, credential } = await createPasskey(
      { request: REQUEST, rpId: "example.com", origin: "https://example.com" },
      now,
    );

    expect(record).toMatchObject({
      type: "passkey",
      title: "Example",
      rpId: "example.com",
      credentialId: credential.credentialId,
      userHandle: REQUEST.userId,
      userName: "alice@example.com",
      displayName: "Alice",
      signCount: 0,
      credentialCreatedAt: now.toISOString(),
    });
    const privateKey = (record as { privateKey: string }).privateKey;
    expect(JSON.stringify(credential)).not.toContain(privateKey);

    const signer = await crypto.subtle.importKey(
      "pkcs8",
      fromBase64(privateKey) as BufferSource,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    const verifier = await crypto.subtle.importKey(
      "spki",
      bytes(credential.publicKey) as BufferSource,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const message = new TextEncoder().encode("assertion");
    const algorithm = { name: "ECDSA", hash: "SHA-256" };
    const signature = await crypto.subtle.sign(algorithm, signer, message);
    expect(await crypto.subtle.verify(algorithm, verifier, signature, message)).toBe(true);
  });

  it("titles a passkey without a site name by its rpId, and makes a new credential each time", async () => {
    const input = {
      request: { ...REQUEST, rpName: " ", userDisplayName: "" },
      rpId: "example.com",
      origin: "https://example.com",
    };
    const [one, two] = await Promise.all([createPasskey(input), createPasskey(input)]);

    expect(one.record).toMatchObject({ title: "example.com" });
    expect(one.record).not.toHaveProperty("displayName");
    expect(one.credential.credentialId).not.toBe(two.credential.credentialId);
  });
});

describe("holdsExcluded", () => {
  const records = [passkeyRecord({ rpId: "example.com", credentialId: "q0VTn8kq3vL0Yb2dE5xwRg" })];

  it("finds an excluded credential the vault holds for the rpId, padded or not", () => {
    expect(holdsExcluded(records, "example.com", ["q0VTn8kq3vL0Yb2dE5xwRg"])).toBe(true);
    expect(holdsExcluded(records, "example.com", ["q0VTn8kq3vL0Yb2dE5xwRg=="])).toBe(true);
  });

  it("ignores another rpId's credential and ids the vault doesn't hold", () => {
    expect(holdsExcluded(records, "other.com", ["q0VTn8kq3vL0Yb2dE5xwRg"])).toBe(false);
    expect(holdsExcluded(records, "example.com", ["AAAA"])).toBe(false);
    expect(holdsExcluded(records, "example.com", [])).toBe(false);
  });
});

/** A DER ECDSA signature back to WebCrypto's `r || s` of 32 bytes each. */
function rawSignature(der: Uint8Array): Uint8Array {
  expect(der[0]).toBe(0x30);
  expect(der[1]).toBe(der.length - 2);
  const parts: Uint8Array[] = [];
  let at = 2;
  for (let i = 0; i < 2; i++) {
    expect(der[at]).toBe(0x02);
    const length = der[at + 1] ?? 0;
    const value = der.slice(at + 2, at + 2 + length);
    // DER: no leading zero unless the next byte has its high bit set.
    if (value.length > 1 && value[0] === 0) expect((value[1] ?? 0) & 0x80).toBe(0x80);
    const padded = new Uint8Array(32);
    const trimmed = value.slice(Math.max(0, value.length - 32));
    padded.set(trimmed, 32 - trimmed.length);
    parts.push(padded);
    at += 2 + length;
  }
  expect(at).toBe(der.length);
  return Uint8Array.from([...(parts[0] ?? []), ...(parts[1] ?? [])]);
}

describe("derSignature", () => {
  it("drops leading zeros and pads a value whose high bit is set", () => {
    const raw = new Uint8Array(64);
    raw[31] = 0x05;
    raw[32] = 0x80;
    expect([...derSignature(raw)]).toEqual([
      0x30,
      0x26,
      0x02,
      0x01,
      0x05,
      0x02,
      0x21,
      0x00,
      0x80,
      ...new Uint8Array(31),
    ]);
  });
});

describe("signPasskey", () => {
  const GET: PasskeyGetRequest = {
    challenge: toBase64Url(new Uint8Array(32).fill(9)),
    allowCredentials: [],
  };

  async function saved() {
    const made = await createPasskey({
      request: REQUEST,
      rpId: "example.com",
      origin: "https://example.com",
    });
    const passkey = passkeyRecord({ ...made.record, signCount: 4 }) as SigningPasskey;
    return { passkey, credential: made.credential };
  }

  it("signs authenticatorData || clientDataHash with the stored key, verifiable by its public key", async () => {
    const { passkey, credential } = await saved();
    const now = new Date("2026-12-12T11:00:00.000Z");
    const { assertion, signCount, lastUsedAt } = await signPasskey(
      { request: GET, origin: "https://login.example.com", passkey },
      now,
    );

    const authData = bytes(assertion.authenticatorData);
    expect(authData.length).toBe(37);
    expect(authData.slice(0, 32)).toEqual(await sha256("example.com"));
    expect(authData[32]).toBe(
      AUTH_DATA_FLAGS.userPresent |
        AUTH_DATA_FLAGS.userVerified |
        AUTH_DATA_FLAGS.backupEligible |
        AUTH_DATA_FLAGS.backedUp,
    );
    expect(authData.slice(33)).toEqual(new Uint8Array([0, 0, 0, 5]));
    expect(signCount).toBe(5);
    expect(lastUsedAt).toBe(now.toISOString());

    const clientDataJSON = bytes(assertion.clientDataJSON);
    expect(JSON.parse(new TextDecoder().decode(clientDataJSON))).toEqual({
      type: "webauthn.get",
      challenge: GET.challenge,
      origin: "https://login.example.com",
      crossOrigin: false,
    });
    const clientDataHash = new Uint8Array(
      await crypto.subtle.digest("SHA-256", clientDataJSON as BufferSource),
    );
    const verifier = await crypto.subtle.importKey(
      "spki",
      bytes(credential.publicKey) as BufferSource,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const signed = Uint8Array.from([...authData, ...clientDataHash]);
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        verifier,
        rawSignature(bytes(assertion.signature)) as BufferSource,
        signed as BufferSource,
      ),
    ).toBe(true);
    expect(assertion.credentialId).toBe(credential.credentialId);
    expect(assertion.userHandle).toBe(REQUEST.userId);
    expect(JSON.stringify(assertion)).not.toContain(passkey.privateKey);
  });

  it("starts the count at 1 for a record without one, and leaves out a missing user handle", async () => {
    const { passkey } = await saved();
    const { signCount: _count, userHandle: _handle, ...rest } = passkey;
    const { assertion, signCount } = await signPasskey({
      request: GET,
      origin: "https://example.com",
      passkey: rest as SigningPasskey,
    });
    expect(signCount).toBe(1);
    expect(assertion).not.toHaveProperty("userHandle");
  });
});

describe("passkeysFor", () => {
  const records = [
    passkeyRecord({
      recordId: "a",
      rpId: "example.com",
      credentialId: "q0VTn8kq3vL0Yb2dE5xwRg",
      privateKey: "k",
      userName: "alice",
      displayName: "Alice",
    }),
    passkeyRecord({
      recordId: "b",
      rpId: "example.com",
      credentialId: "AAECAwQFBgcICQoLDA0ODw",
      privateKey: "k",
    }),
    passkeyRecord({
      recordId: "c",
      rpId: "login.example.com",
      credentialId: "BAU",
      privateKey: "k",
    }),
    passkeyRecord({ recordId: "d", rpId: "example.com", credentialId: "BgY" }),
  ];

  it("lists the passkeys of exactly the rpId that can sign, never one above or below it", () => {
    expect(passkeysFor(records, "example.com", []).map((p) => p.recordId)).toEqual(["a", "b"]);
    expect(passkeysFor(records, "login.example.com", []).map((p) => p.recordId)).toEqual(["c"]);
    expect(passkeysFor(records, "other.com", [])).toEqual([]);
  });

  it("limits the list to allowCredentials, padded or not", () => {
    expect(
      passkeysFor(records, "example.com", ["q0VTn8kq3vL0Yb2dE5xwRg=="]).map((p) => p.recordId),
    ).toEqual(["a"]);
    expect(passkeysFor(records, "example.com", ["BAU"])).toEqual([]);
  });

  it("shows the prompt the account and title only", () => {
    const [first, second] = passkeysFor(records, "example.com", []);
    expect(first && passkeyAccount(first)).toEqual({
      credentialId: "q0VTn8kq3vL0Yb2dE5xwRg",
      title: "Example",
      userName: "alice",
      displayName: "Alice",
    });
    expect(second && passkeyAccount(second)).toEqual({
      credentialId: "AAECAwQFBgcICQoLDA0ODw",
      title: "Example",
    });
  });
});

describe("ML-DSA-44 passkeys", () => {
  const ML_DSA = { name: "ML-DSA-44" } as unknown as AlgorithmIdentifier;
  const GET: PasskeyGetRequest = {
    challenge: toBase64Url(new Uint8Array(32).fill(3)),
    allowCredentials: [],
  };
  const create = (algorithms: number[]) =>
    createPasskey({
      request: { ...REQUEST, algorithms },
      rpId: "example.com",
      origin: "https://example.com",
    });
  const coseKeyOf = (credential: { authenticatorData: string }) => {
    const authData = bytes(credential.authenticatorData);
    return decodeCbor(authData.slice(55 + 16)) as Map<Cbor, Cbor>;
  };

  it.each([
    ["both, ES256 first", [-7, -48], -48],
    ["only ML-DSA-44", [-48], -48],
    ["only ES256", [-7, -257], -7],
    ["none (WebAuthn's default)", [], -7],
  ])("makes the key for a site listing %s", async (_label, algorithms, expected) => {
    const { record, credential } = await create(algorithms);
    expect(credential.algorithm).toBe(expected);
    expect(record).toMatchObject({ algorithm: expected });
    expect(coseKeyOf(credential).get(3)).toBe(expected);
  });

  it("refuses a request that lists neither", async () => {
    await expect(create([-8, -257])).rejects.toThrow(/no algorithm/);
  });

  it("attests the AKP COSE key and saves its seed as PKCS8, the public key as SPKI", async () => {
    const { record, credential } = await create([-48]);

    const coseKey = coseKeyOf(credential);
    expect([...coseKey.keys()]).toEqual([1, 3, -1]);
    expect(coseKey.get(1)).toBe(7);
    const publicKey = coseKey.get(-1) as Uint8Array;
    expect(publicKey.length).toBe(1312);
    const spki = bytes(credential.publicKey);
    expect(spki.slice(-1312)).toEqual(publicKey);

    const privateKey = fromBase64((record as { privateKey: string }).privateKey);
    expect(privateKey.length).toBe(54);
    expect(JSON.stringify(credential)).not.toContain((record as { privateKey: string }).privateKey);
    // WebCrypto takes both encodings, and the private key signs for the attested public key.
    const signer = await crypto.subtle.importKey(
      "pkcs8",
      privateKey as BufferSource,
      ML_DSA,
      false,
      ["sign"],
    );
    const verifier = await crypto.subtle.importKey("spki", spki as BufferSource, ML_DSA, false, [
      "verify",
    ]);
    const message = new TextEncoder().encode("assertion");
    const signature = await crypto.subtle.sign(ML_DSA, signer, message);
    expect(await crypto.subtle.verify(ML_DSA, verifier, signature, message)).toBe(true);
  });

  async function saved(fields: Record<string, unknown> = {}) {
    const made = await create([-48]);
    const passkey = passkeyRecord({ ...made.record, ...fields }) as SigningPasskey;
    return { passkey, credential: made.credential };
  }

  async function verifies(
    credential: { publicKey: string },
    assertion: { authenticatorData: string; clientDataJSON: string; signature: string },
  ) {
    const verifier = await crypto.subtle.importKey(
      "spki",
      bytes(credential.publicKey) as BufferSource,
      ML_DSA,
      false,
      ["verify"],
    );
    const clientDataHash = new Uint8Array(
      await crypto.subtle.digest("SHA-256", bytes(assertion.clientDataJSON) as BufferSource),
    );
    const signed = Uint8Array.from([...bytes(assertion.authenticatorData), ...clientDataHash]);
    return crypto.subtle.verify(
      ML_DSA,
      verifier,
      bytes(assertion.signature) as BufferSource,
      signed as BufferSource,
    );
  }

  it("signs a sign-in with ML-DSA-44, the raw 2420-byte signature", async () => {
    const { passkey, credential } = await saved();
    const { assertion, signCount } = await signPasskey({
      request: GET,
      origin: "https://example.com",
      passkey,
    });

    expect(signCount).toBe(1);
    expect(bytes(assertion.signature).length).toBe(2420);
    expect(await verifies(credential, assertion)).toBe(true);
  });

  it("still signs with ML-DSA-44 when an older app's edit dropped the algorithm", async () => {
    const { passkey, credential } = await saved();
    const { algorithm: _, ...edited } = passkey;

    expect(passkeyAlgorithmOf(edited)).toBe(-48);
    const { assertion } = await signPasskey({
      request: GET,
      origin: "https://example.com",
      passkey: edited as SigningPasskey,
    });
    expect(await verifies(credential, assertion)).toBe(true);
  });

  it("signs a passkey stored without an algorithm with ES256, as before", async () => {
    const made = await create([-7]);
    const { algorithm: _, ...old } = made.record as { algorithm?: number };
    const passkey = passkeyRecord(old) as SigningPasskey;

    expect(passkeyAlgorithmOf(passkey)).toBe(-7);
    const { assertion } = await signPasskey({
      request: GET,
      origin: "https://example.com",
      passkey,
    });
    expect(bytes(assertion.signature)[0]).toBe(0x30);
  });

  it("leaves a passkey of an algorithm it doesn't know alone: not listed, never signed", async () => {
    const { passkey } = await saved({ algorithm: -50 });

    expect(passkeysFor([passkey], "example.com", [])).toEqual([]);
    await expect(
      signPasskey({ request: GET, origin: "https://example.com", passkey }),
    ).rejects.toThrow(/Unknown passkey algorithm -50/);
  });

  it("reads the algorithm from the key only for an ML-DSA-44 seed", () => {
    const seed = toBase64(mlDsa44Pkcs8(generateMlDsa44Seed()));
    expect(passkeyAlgorithmOf({ privateKey: seed })).toBe(-48);
    expect(passkeyAlgorithmOf({ privateKey: seed, algorithm: -7 })).toBe(-7);
    expect(passkeyAlgorithmOf({ privateKey: "not base64!" })).toBe(-7);
  });
});
