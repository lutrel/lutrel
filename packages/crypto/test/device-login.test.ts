import { createPublicKey, verify } from "node:crypto";
import { fromBase64 } from "@repo/util";
import { describe, expect, it } from "vitest";
import {
  desktopDeviceKey,
  desktopDeviceLoginMessage,
  desktopDevicePublicKey,
  deviceLoginChallenge,
  deviceSessionKey,
  generateDeviceLoginKeyPair,
  signDesktopDeviceLogin,
} from "../src/device-login";

describe("device login", () => {
  it("both sides derive the same session key", async () => {
    const client = generateDeviceLoginKeyPair();
    const server = generateDeviceLoginKeyPair();
    const challenge = deviceLoginChallenge(
      new Uint8Array(32).fill(1),
      server.publicKey,
      client.publicKey,
    );

    const onClient = await deviceSessionKey(client.privateKey, server.publicKey, challenge);
    const onServer = await deviceSessionKey(server.privateKey, client.publicKey, challenge);
    expect(onClient).toBe(onServer);
  });

  it("binds the challenge to the nonce and both public keys", () => {
    const a = generateDeviceLoginKeyPair().publicKey;
    const b = generateDeviceLoginKeyPair().publicKey;
    const c = generateDeviceLoginKeyPair().publicKey;
    const nonce = new Uint8Array(32).fill(1);
    const base = deviceLoginChallenge(nonce, a, b);

    expect(deviceLoginChallenge(nonce, a, b)).toEqual(base);
    expect(deviceLoginChallenge(new Uint8Array(32).fill(2), a, b)).not.toEqual(base);
    expect(deviceLoginChallenge(nonce, c, b)).not.toEqual(base);
    expect(deviceLoginChallenge(nonce, a, c)).not.toEqual(base);
  });

  it("another challenge gives another session key", async () => {
    const client = generateDeviceLoginKeyPair();
    const server = generateDeviceLoginKeyPair();
    const first = await deviceSessionKey(client.privateKey, server.publicKey, new Uint8Array(32));
    const second = await deviceSessionKey(
      client.privateKey,
      server.publicKey,
      new Uint8Array(32).fill(1),
    );
    expect(first).not.toBe(second);
  });
});

describe("desktop device key", () => {
  const secret = new Uint8Array(32).fill(9);
  const challenge = new Uint8Array(32).fill(4);

  function verifies(publicKey: string, signature: string, message: Uint8Array) {
    const key = createPublicKey({
      key: Buffer.from(fromBase64(publicKey)),
      format: "der",
      type: "spki",
    });
    expect(key.asymmetricKeyType).toBe("ed25519");
    return verify(null, message, key, Buffer.from(fromBase64(signature)));
  }

  it("signs the tagged challenge; the SPKI public key verifies it as the server does", async () => {
    const key = await desktopDeviceKey(secret);
    const signature = signDesktopDeviceLogin(key, challenge);

    expect(
      verifies(desktopDevicePublicKey(key), signature, desktopDeviceLoginMessage(challenge)),
    ).toBe(true);
    expect(verifies(desktopDevicePublicKey(key), signature, challenge)).toBe(false);
  });

  it("is the same key for the same Touch ID secret, another for another", async () => {
    const key = await desktopDeviceKey(secret);
    expect(await desktopDeviceKey(secret.slice())).toEqual(key);
    expect(await desktopDeviceKey(new Uint8Array(32).fill(8))).not.toEqual(key);
  });

  it("leaves the secret as it is (the account key's unwrap still needs it)", async () => {
    const input = secret.slice();
    await desktopDeviceKey(input);
    expect(input).toEqual(secret);
  });
});
