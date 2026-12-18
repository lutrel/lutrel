import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { describe, expect, it } from "vitest";
import {
  generateMlDsa44Seed,
  ML_DSA_44_PUBLIC_KEY_BYTES,
  ML_DSA_44_SIGNATURE_BYTES,
  mlDsa44Pkcs8,
  mlDsa44PublicKey,
  mlDsa44SeedFromPkcs8,
  mlDsa44Spki,
  signMlDsa44,
} from "../src/ml-dsa";

const message = new TextEncoder().encode("authenticatorData || clientDataHash");

// Node's WebCrypto has ML-DSA with OpenSSL 3.5: an implementation of RFC 9881 besides ours.
const webCryptoMlDsa = await crypto.subtle
  .generateKey({ name: "ML-DSA-44" } as unknown as AlgorithmIdentifier, false, ["sign"])
  .then(
    () => true,
    () => false,
  );

describe("ML-DSA-44", () => {
  it("signs with the seed, verifiable by its public key, at FIPS 204's sizes", () => {
    const seed = generateMlDsa44Seed();
    const publicKey = mlDsa44PublicKey(seed);
    const signature = signMlDsa44(seed, message);

    expect(seed.length).toBe(32);
    expect(publicKey.length).toBe(ML_DSA_44_PUBLIC_KEY_BYTES);
    expect(signature.length).toBe(ML_DSA_44_SIGNATURE_BYTES);
    expect(ml_dsa44.verify(signature, message, publicKey)).toBe(true);
    expect(ml_dsa44.verify(signature, new Uint8Array(1), publicKey)).toBe(false);
  });

  it("derives the same key from the same seed, and another from another", () => {
    const seed = generateMlDsa44Seed();
    expect(mlDsa44PublicKey(seed)).toEqual(mlDsa44PublicKey(seed.slice()));
    expect(mlDsa44PublicKey(seed)).not.toEqual(mlDsa44PublicKey(generateMlDsa44Seed()));
  });

  it("refuses a seed that isn't 32 bytes", () => {
    expect(() => mlDsa44PublicKey(new Uint8Array(31))).toThrow(/32 bytes/);
    expect(() => mlDsa44Pkcs8(new Uint8Array(64))).toThrow(/32 bytes/);
  });

  it("stores the seed as PKCS8 in seed form and reads it back, refusing other keys", () => {
    const seed = generateMlDsa44Seed();
    const pkcs8 = mlDsa44Pkcs8(seed);

    expect(pkcs8.length).toBe(54);
    expect(mlDsa44SeedFromPkcs8(pkcs8)).toEqual(seed);
    expect(mlDsa44SeedFromPkcs8(pkcs8.slice(0, 53))).toBeUndefined();
    const otherOid = pkcs8.slice();
    otherOid[17] = 0x12; // id-ml-dsa-65
    expect(mlDsa44SeedFromPkcs8(otherOid)).toBeUndefined();
  });

  it("encodes the public key as SPKI: the algorithm and the raw key", () => {
    const publicKey = mlDsa44PublicKey(generateMlDsa44Seed());
    const spki = mlDsa44Spki(publicKey);

    expect(spki.length).toBe(1334);
    expect(spki.slice(-ML_DSA_44_PUBLIC_KEY_BYTES)).toEqual(publicKey);
    expect(() => mlDsa44Spki(publicKey.slice(1))).toThrow(/1312 bytes/);
  });

  it.runIf(webCryptoMlDsa)("matches WebCrypto's PKCS8 and SPKI, both ways", async () => {
    const algorithm = { name: "ML-DSA-44" } as unknown as AlgorithmIdentifier;
    const seed = generateMlDsa44Seed();
    const signer = await crypto.subtle.importKey(
      "pkcs8",
      mlDsa44Pkcs8(seed) as BufferSource,
      algorithm,
      true,
      ["sign"],
    );
    const verifier = await crypto.subtle.importKey(
      "spki",
      mlDsa44Spki(mlDsa44PublicKey(seed)) as BufferSource,
      algorithm,
      true,
      ["verify"],
    );

    expect(
      await crypto.subtle.verify(
        algorithm,
        verifier,
        signMlDsa44(seed, message) as BufferSource,
        message,
      ),
    ).toBe(true);
    const theirs = new Uint8Array(await crypto.subtle.sign(algorithm, signer, message));
    expect(ml_dsa44.verify(theirs, message, mlDsa44PublicKey(seed))).toBe(true);
    expect(new Uint8Array(await crypto.subtle.exportKey("pkcs8", signer))).toEqual(
      mlDsa44Pkcs8(seed),
    );
  });
});
