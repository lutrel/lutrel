import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, randomBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";
import {
  NATIVE_ANSWER_CONTEXT,
  NATIVE_CODE_CONTEXT,
  NATIVE_PAIR_CONTEXT,
  NATIVE_UNLOCK_CONTEXT,
  type NativeSealedAnswer,
  nativePairingCode,
  nativePairingCommitment,
  nativePublicKey,
  nativeUnlockMessage,
  newNativePairingKey,
  openNativeUnlockAnswer,
  signNativePairing,
  signNativeUnlock,
} from "../src/native-pairing";

const text = (value: string) => new TextEncoder().encode(value);
const filled = (byte: number) => new Uint8Array(32).fill(byte);

function counterBytes(counter: number) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(counter));
  return bytes;
}

/** The app's `protocol::seal`, written out from the doc: ephemeral X25519, HKDF-SHA256, XChaCha20-Poly1305. */
function seal(publicKey: Uint8Array, counter: number, plaintext: Uint8Array): NativeSealedAnswer {
  const recipient = ed25519.utils.toMontgomery(publicKey);
  const secret = randomBytes(32);
  const epk = x25519.getPublicKey(secret);
  const shared = x25519.getSharedSecret(secret, recipient);
  const info = concatBytes(text(NATIVE_ANSWER_CONTEXT), epk, recipient, counterBytes(counter));
  const key = hkdf(sha256, shared, undefined, info, 32);
  const nonce = randomBytes(24);
  return { epk, nonce, ciphertext: xchacha20poly1305(key, nonce).encrypt(plaintext) };
}

describe("native pairing", () => {
  it("uses the desktop app's context strings", () => {
    const source = readFileSync(
      new URL("../../../apps/desktop/src-tauri/src/native_messaging/protocol.rs", import.meta.url),
      "utf8",
    );
    const contexts = [...source.matchAll(/const (\w+_CONTEXT): &\[u8\] = b"([^"]*)";/g)].map(
      ([, name, value]) => [name, value?.replace("\\0", "\0")],
    );
    expect(Object.fromEntries(contexts)).toEqual({
      PAIR_CONTEXT: NATIVE_PAIR_CONTEXT,
      CODE_CONTEXT: NATIVE_CODE_CONTEXT,
      UNLOCK_CONTEXT: NATIVE_UNLOCK_CONTEXT,
      ANSWER_CONTEXT: NATIVE_ANSWER_CONTEXT,
    });
  });

  it("signs the pairing transcript with the paired key", () => {
    const secretKey = newNativePairingKey();
    const key = nativePublicKey(secretKey);
    const appNonce = filled(1);
    const extensionNonce = filled(2);
    const signature = signNativePairing(secretKey, appNonce, extensionNonce);
    const transcript = concatBytes(
      text(NATIVE_PAIR_CONTEXT),
      key,
      sha256(extensionNonce),
      appNonce,
      extensionNonce,
    );
    expect(nativePairingCommitment(extensionNonce)).toEqual(sha256(extensionNonce));
    expect(ed25519.verify(signature, transcript, key)).toBe(true);
    expect(ed25519.verify(signature, transcript, nativePublicKey(newNativePairingKey()))).toBe(
      false,
    );
  });

  it("derives six digits from the key and both nonces", () => {
    const key = filled(9);
    const code = nativePairingCode(key, filled(1), filled(2));
    const digest = createHash("sha256")
      .update(text(NATIVE_CODE_CONTEXT))
      .update(key)
      .update(filled(1))
      .update(filled(2))
      .digest();
    expect(code).toBe((digest.readBigUInt64BE(0) % 1_000_000n).toString().padStart(6, "0"));
    expect(code).toMatch(/^\d{6}$/);
    expect(nativePairingCode(key, filled(3), filled(2))).not.toBe(code);
    expect(nativePairingCode(key, filled(1), filled(3))).not.toBe(code);
    expect(nativePairingCode(filled(8), filled(1), filled(2))).not.toBe(code);
  });

  it("signs the key and the counter for an unlock", () => {
    const secretKey = newNativePairingKey();
    const key = nativePublicKey(secretKey);
    const signature = signNativeUnlock(secretKey, 3);
    expect(nativeUnlockMessage(key, 3)).toEqual(
      concatBytes(text(NATIVE_UNLOCK_CONTEXT), key, counterBytes(3)),
    );
    expect(ed25519.verify(signature, nativeUnlockMessage(key, 3), key)).toBe(true);
    expect(ed25519.verify(signature, nativeUnlockMessage(key, 4), key)).toBe(false);
    expect(() => signNativeUnlock(secretKey, 0)).toThrow();
  });

  it("opens an answer only with the paired key and only for its counter", () => {
    const secretKey = newNativePairingKey();
    const sealed = seal(nativePublicKey(secretKey), 5, text("bundle"));
    expect(new TextDecoder().decode(openNativeUnlockAnswer(secretKey, 5, sealed))).toBe("bundle");
    expect(() => openNativeUnlockAnswer(secretKey, 6, sealed)).toThrow();
    expect(() => openNativeUnlockAnswer(newNativePairingKey(), 5, sealed)).toThrow();
  });
});
