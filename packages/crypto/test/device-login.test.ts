import { x25519 } from "@noble/curves/ed25519.js";
import { finishDeviceLoginInputSchema, startDeviceLoginOutputSchema } from "@repo/schema";
import { toBase64 } from "@repo/util";
import { describe, expect, it } from "vitest";
import {
  decapsulateDeviceLogin,
  deviceLoginChallenge,
  deviceSessionKey,
  deviceSessionKeyBytes,
  encapsulateDeviceLogin,
  generateDeviceLoginKeyPair,
} from "../src/device-login";

const nonce = new Uint8Array(32).fill(1);

describe("device login", () => {
  it("both sides derive the same session key", async () => {
    const server = generateDeviceLoginKeyPair();
    const { ciphertext, sharedSecret } = encapsulateDeviceLogin(server.publicKey);
    const challenge = deviceLoginChallenge(nonce, server.publicKey, ciphertext);

    const opened = decapsulateDeviceLogin(server.privateKey, ciphertext);
    expect(await deviceSessionKey(opened, challenge)).toBe(
      toBase64(await deviceSessionKeyBytes(sharedSecret, challenge)),
    );
  });

  it("sends an X-Wing public key and ciphertext, as the schemas take them", () => {
    const { privateKey, publicKey } = generateDeviceLoginKeyPair();
    const { ciphertext } = encapsulateDeviceLogin(publicKey);

    expect([privateKey.length, publicKey.length, ciphertext.length]).toEqual([32, 1216, 1120]);
    const { serverPublicKey } = startDeviceLoginOutputSchema.shape;
    const { clientCiphertext } = finishDeviceLoginInputSchema.shape;
    expect(serverPublicKey.safeParse(toBase64(publicKey)).success).toBe(true);
    expect(clientCiphertext.safeParse(toBase64(ciphertext)).success).toBe(true);
  });

  it("another server key, or a changed ciphertext, opens another secret", () => {
    const server = generateDeviceLoginKeyPair();
    const { ciphertext, sharedSecret } = encapsulateDeviceLogin(server.publicKey);

    const other = generateDeviceLoginKeyPair();
    expect(decapsulateDeviceLogin(other.privateKey, ciphertext)).not.toEqual(sharedSecret);
    // The ML-KEM half alone: its implicit rejection gives a secret nobody else has.
    const changed = ciphertext.slice();
    changed[0]! ^= 1;
    expect(decapsulateDeviceLogin(server.privateKey, changed)).not.toEqual(sharedSecret);
  });

  it("refuses an X25519 key in the place of either message", () => {
    const { privateKey } = generateDeviceLoginKeyPair();
    const classical = x25519.getPublicKey(new Uint8Array(32).fill(3));
    expect(() => encapsulateDeviceLogin(classical)).toThrow();
    expect(() => decapsulateDeviceLogin(privateKey, classical)).toThrow();
  });

  it("binds the challenge to the nonce, the server's public key and the ciphertext", () => {
    const a = generateDeviceLoginKeyPair().publicKey;
    const b = generateDeviceLoginKeyPair().publicKey;
    const { ciphertext } = encapsulateDeviceLogin(a);
    const base = deviceLoginChallenge(nonce, a, ciphertext);

    expect(deviceLoginChallenge(nonce, a, ciphertext)).toEqual(base);
    expect(deviceLoginChallenge(new Uint8Array(32).fill(2), a, ciphertext)).not.toEqual(base);
    expect(deviceLoginChallenge(nonce, b, ciphertext)).not.toEqual(base);
    // Its first and last byte: the ML-KEM half and the X25519 half.
    for (const at of [0, ciphertext.length - 1]) {
      const changed = ciphertext.slice();
      changed[at]! ^= 1;
      expect(deviceLoginChallenge(nonce, a, changed)).not.toEqual(base);
    }
  });

  it("another challenge gives another session key", async () => {
    const { sharedSecret } = encapsulateDeviceLogin(generateDeviceLoginKeyPair().publicKey);
    const first = await deviceSessionKey(sharedSecret, new Uint8Array(32));
    expect(await deviceSessionKey(sharedSecret, new Uint8Array(32).fill(1))).not.toBe(first);
  });
});
