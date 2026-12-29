import { createPublicKey, verify } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { finishDeviceLoginInputSchema, registerDeviceCredentialInputSchema } from "@repo/schema";
import { fromBase64 } from "@repo/util";
import { describe, expect, it } from "vitest";
import {
  desktopDeviceKey,
  desktopDeviceLoginMessage,
  desktopDevicePublicKey,
  isDesktopDevicePublicKey,
  signDesktopDeviceLogin,
  verifyDesktopDeviceLogin,
} from "../src/desktop-device-key";

const secret = new Uint8Array(32).fill(9);
const challenge = new Uint8Array(32).fill(4);
const ED25519_PUBLIC_KEY = 32;
const ED25519_SIGNATURE = 64;

async function party(seed = secret) {
  const key = await desktopDeviceKey(seed);
  return {
    key,
    publicKey: fromBase64(desktopDevicePublicKey(key)),
    signature: fromBase64(signDesktopDeviceLogin(key, challenge)),
  };
}

// Node's WebCrypto has ML-DSA with OpenSSL 3.5: a second implementation besides noble's.
const mlDsa65 = { name: "ML-DSA-65" } as unknown as AlgorithmIdentifier;
const webCryptoMlDsa = await crypto.subtle.generateKey(mlDsa65, false, ["sign"]).then(
  () => true,
  () => false,
);

describe("desktop device key", () => {
  it("signs the challenge with both keys", async () => {
    const { publicKey, signature } = await party();
    expect(publicKey.length).toBe(ED25519_PUBLIC_KEY + 1952);
    expect(signature.length).toBe(ED25519_SIGNATURE + 3309);
    expect(verifyDesktopDeviceLogin(publicKey, signature, challenge)).toBe(true);
    expect(verifyDesktopDeviceLogin(publicKey, signature, new Uint8Array(32))).toBe(false);
  });

  it("fits the schemas of the enrollment and the login", async () => {
    const key = await desktopDeviceKey(secret);
    const { publicKey } = registerDeviceCredentialInputSchema.shape;
    const { signature } = finishDeviceLoginInputSchema.shape;
    expect(publicKey.safeParse(desktopDevicePublicKey(key)).success).toBe(true);
    expect(signature.safeParse(signDesktopDeviceLogin(key, challenge)).success).toBe(true);
  });

  it("refuses the login when either signature is wrong", async () => {
    const { publicKey, signature } = await party();
    const other = await party(new Uint8Array(32).fill(8));
    const ed = (s: Uint8Array) => s.slice(0, ED25519_SIGNATURE);
    const mlDsa = (s: Uint8Array) => s.slice(ED25519_SIGNATURE);
    const check = (...halves: Uint8Array[]) =>
      verifyDesktopDeviceLogin(publicKey, concatBytes(...halves), challenge);

    expect(check(ed(signature), mlDsa(signature))).toBe(true);
    expect(check(ed(other.signature), mlDsa(signature))).toBe(false);
    expect(check(ed(signature), mlDsa(other.signature))).toBe(false);
    expect(check(new Uint8Array(ED25519_SIGNATURE), mlDsa(signature))).toBe(false);
    expect(check(ed(signature), new Uint8Array(3309))).toBe(false);
  });

  it("refuses the login when either signature is missing", async () => {
    const { publicKey, signature } = await party();
    for (const half of [
      signature.slice(0, ED25519_SIGNATURE),
      signature.slice(ED25519_SIGNATURE),
      new Uint8Array(0),
      concatBytes(signature, new Uint8Array(1)),
    ])
      expect(verifyDesktopDeviceLogin(publicKey, half, challenge)).toBe(false);
  });

  it("signs a tagged message, never the bare challenge", async () => {
    const { publicKey, signature } = await party();
    const ed = signature.slice(0, ED25519_SIGNATURE);
    const mlDsa = signature.slice(ED25519_SIGNATURE);
    const edKey = publicKey.slice(0, ED25519_PUBLIC_KEY);
    const mlDsaKey = publicKey.slice(ED25519_PUBLIC_KEY);

    const message = desktopDeviceLoginMessage(challenge);
    expect(ed25519.verify(ed, message, edKey)).toBe(true);
    expect(ml_dsa65.verify(mlDsa, message, mlDsaKey)).toBe(true);
    expect(ed25519.verify(ed, challenge, edKey)).toBe(false);
    expect(ml_dsa65.verify(mlDsa, challenge, mlDsaKey)).toBe(false);
  });

  it("its Ed25519 half verifies with Node's crypto too", async () => {
    const { publicKey, signature } = await party();
    const x = Buffer.from(publicKey.slice(0, ED25519_PUBLIC_KEY)).toString("base64url");
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
    const message = desktopDeviceLoginMessage(challenge);
    expect(verify(null, message, key, signature.slice(0, ED25519_SIGNATURE))).toBe(true);
  });

  it.runIf(webCryptoMlDsa)("its ML-DSA-65 half verifies with WebCrypto too", async () => {
    const { publicKey, signature } = await party();
    const key = await crypto.subtle.importKey(
      "raw-public" as "raw",
      publicKey.slice(ED25519_PUBLIC_KEY),
      mlDsa65,
      false,
      ["verify"],
    );
    const mlDsa = signature.slice(ED25519_SIGNATURE);
    const message = desktopDeviceLoginMessage(challenge) as BufferSource;
    expect(await crypto.subtle.verify(mlDsa65, key, mlDsa, message)).toBe(true);
  });

  it("is the same key for the same Touch ID secret, another for another", async () => {
    const key = await desktopDeviceKey(secret);
    expect(key.length).toBe(64);
    expect(key.slice(0, 32)).not.toEqual(key.slice(32));
    expect(await desktopDeviceKey(secret.slice())).toEqual(key);
    expect(await desktopDeviceKey(new Uint8Array(32).fill(8))).not.toEqual(key);
  });

  it("leaves the secret as it is (the account key's unwrap still needs it)", async () => {
    const input = secret.slice();
    await desktopDeviceKey(input);
    expect(input).toEqual(secret);
  });

  it("only a key with both halves is a device public key", async () => {
    const { publicKey } = await party();
    expect(isDesktopDevicePublicKey(publicKey)).toBe(true);
    expect(isDesktopDevicePublicKey(publicKey.slice(0, ED25519_PUBLIC_KEY))).toBe(false);
    expect(isDesktopDevicePublicKey(publicKey.slice(ED25519_PUBLIC_KEY))).toBe(false);
    expect(verifyDesktopDeviceLogin(publicKey.slice(0, 32), new Uint8Array(3373), challenge)).toBe(
      false,
    );
  });
});
