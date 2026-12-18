import { readFileSync } from "node:fs";
import { x25519 } from "@noble/curves/ed25519.js";
import { concatBytes, hexToBytes } from "@noble/hashes/utils.js";
import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import { sealedVaultKeySchema, userKeyPairSchema } from "@repo/schema";
import { fromBase64, fromString, toBase64 } from "@repo/util";
import { describe, expect, it } from "vitest";
import { encryptXChaChaWithAAD } from "../src/encryption";
import {
  createUserKeyPair,
  openAnonymousSeal,
  openSealedVaultKey,
  publicKeyFingerprint,
  sealAnonymous,
  sealToPublicKey,
  sealVaultKey,
  USER_PUBLIC_KEY_BYTES,
  type UserSecretKeyPair,
  unsealFromPublicKey,
  unwrapUserPrivateKey,
} from "../src/user-key-pair";
import { genKey } from "../src/util/secrets-utils";

const AAD = fromString("lutrel/vault-key/v1/vault-a/1");
const KEM_CT = 1120;
const xwingVectors = JSON.parse(
  readFileSync(new URL("./fixtures/xwing-draft-11.json", import.meta.url), "utf8"),
) as { vectors: { seed: string; pk: string; eseed: string; ct: string; ss: string }[] };

function party() {
  const accountKey = genKey();
  const keyPair = createUserKeyPair(accountKey);
  const privateKey = unwrapUserPrivateKey(accountKey, keyPair);
  return { keyPair, privateKey, secret: { privateKey, publicKey: keyPair.publicKey } };
}

/** A keypair from its two halves, so a test can share one half with another keypair. */
function keyPairFrom(kemSeed: Uint8Array, authKey: Uint8Array): UserSecretKeyPair {
  return {
    privateKey: concatBytes(kemSeed, authKey),
    publicKey: toBase64(concatBytes(xwing.getPublicKey(kemSeed), x25519.getPublicKey(authKey))),
  };
}

const halves = (privateKey: Uint8Array) => [privateKey.slice(0, 32), privateKey.slice(32)] as const;

describe("X-Wing (draft-connolly-cfrg-xwing-kem-11 test vectors)", () => {
  it.each(xwingVectors.vectors.map((v, i) => [i, v] as const))("vector %i", (_, v) => {
    const seed = hexToBytes(v.seed);
    const { publicKey, secretKey } = xwing.keygen(seed);
    expect(publicKey).toEqual(hexToBytes(v.pk));
    expect(secretKey).toEqual(seed);

    const { cipherText, sharedSecret } = xwing.encapsulate(publicKey, hexToBytes(v.eseed));
    expect(cipherText).toEqual(hexToBytes(v.ct));
    expect(sharedSecret).toEqual(hexToBytes(v.ss));
    expect(xwing.decapsulate(hexToBytes(v.ct), seed)).toEqual(hexToBytes(v.ss));
  });
});

describe("createUserKeyPair / unwrapUserPrivateKey", () => {
  it("wraps both private keys under the account key, matching the public key", () => {
    const accountKey = genKey();
    const keyPair = createUserKeyPair(accountKey);

    expect(keyPair.keyVersion).toBe(1);
    expect(fromBase64(keyPair.publicKey)).toHaveLength(USER_PUBLIC_KEY_BYTES);
    expect(userKeyPairSchema.parse(keyPair)).toEqual(keyPair);
    const privateKey = unwrapUserPrivateKey(accountKey, keyPair);
    expect(privateKey).toHaveLength(64);
    const [kemSeed, authKey] = halves(privateKey);
    expect(keyPairFrom(kemSeed, authKey).publicKey).toBe(keyPair.publicKey);
  });

  it("creates a different keypair every time", () => {
    const accountKey = genKey();
    expect(createUserKeyPair(accountKey).publicKey).not.toBe(
      createUserKeyPair(accountKey).publicKey,
    );
  });

  it("doesn't open under another account key", () => {
    const keyPair = createUserKeyPair(genKey());
    expect(() => unwrapUserPrivateKey(genKey(), keyPair)).toThrow();
  });

  it("doesn't open under another key version (AAD)", () => {
    const accountKey = genKey();
    const keyPair = createUserKeyPair(accountKey);
    expect(() => unwrapUserPrivateKey(accountKey, { ...keyPair, keyVersion: 2 })).toThrow();
  });

  it("rejects a private key paired with someone else's public key, or either half of it", () => {
    const accountKey = genKey();
    const mine = createUserKeyPair(accountKey);
    const other = fromBase64(createUserKeyPair(genKey()).publicKey);
    const own = fromBase64(mine.publicKey);
    const swaps = [
      other,
      concatBytes(other.subarray(0, 1216), own.subarray(1216)),
      concatBytes(own.subarray(0, 1216), other.subarray(1216)),
    ];
    for (const publicKey of swaps) {
      expect(() =>
        unwrapUserPrivateKey(accountKey, { ...mine, publicKey: toBase64(publicKey) }),
      ).toThrow("doesn't match");
    }
  });

  it("rejects a correctly wrapped private key that isn't the public key's", () => {
    // The server can't produce this (it has no account key), but the check
    // doesn't rely on that.
    const accountKey = genKey();
    const keyPair = createUserKeyPair(accountKey);
    const [encryptedPrivateKey, privateKeyEncryptionNonce] = encryptXChaChaWithAAD(
      accountKey,
      concatBytes(genKey(), genKey()),
      fromString("lutrel/user-private-key/v2/1"),
    );
    expect(() =>
      unwrapUserPrivateKey(accountKey, {
        ...keyPair,
        encryptedPrivateKey,
        privateKeyEncryptionNonce,
      }),
    ).toThrow("doesn't match");
  });

  it("refuses the X25519-only v1 keypair", () => {
    const accountKey = genKey();
    const v1Private = genKey();
    const [encryptedPrivateKey, privateKeyEncryptionNonce] = encryptXChaChaWithAAD(
      accountKey,
      v1Private,
      fromString("lutrel/user-private-key/v1/1"),
    );
    const v1 = {
      keyVersion: 1,
      publicKey: toBase64(x25519.getPublicKey(v1Private)),
      encryptedPrivateKey,
      privateKeyEncryptionNonce,
    };
    expect(userKeyPairSchema.safeParse(v1).success).toBe(false);
    expect(() => unwrapUserPrivateKey(accountKey, v1)).toThrow("Unsupported public key");
  });
});

describe("sealToPublicKey / unsealFromPublicKey", () => {
  it("round-trips from the sender to the recipient's private key", async () => {
    const sender = party();
    const recipient = party();
    const vaultKey = genKey();

    const sealed = await sealToPublicKey(sender.secret, recipient.keyPair.publicKey, vaultKey, AAD);

    expect(
      await unsealFromPublicKey(recipient.secret, sender.keyPair.publicKey, sealed, AAD),
    ).toEqual(vaultKey);
  });

  it("encapsulates afresh per seal", async () => {
    const sender = party();
    const { keyPair } = party();
    const vaultKey = genKey();
    const a = fromBase64(await sealToPublicKey(sender.secret, keyPair.publicKey, vaultKey, AAD));
    const b = fromBase64(await sealToPublicKey(sender.secret, keyPair.publicKey, vaultKey, AAD));
    expect(a.subarray(0, KEM_CT)).not.toEqual(b.subarray(0, KEM_CT));
  });

  it("lays out X-Wing ciphertext ‖ nonce ‖ ciphertext + tag", async () => {
    const sender = party();
    const { keyPair } = party();
    const sealed = await sealToPublicKey(sender.secret, keyPair.publicKey, genKey(), AAD);
    expect(fromBase64(sealed)).toHaveLength(KEM_CT + 24 + 32 + 16);
  });

  it("doesn't open with another private key", async () => {
    const sender = party();
    const { keyPair } = party();
    const other = party();
    const sealed = await sealToPublicKey(sender.secret, keyPair.publicKey, genKey(), AAD);
    await expect(
      unsealFromPublicKey(other.secret, sender.keyPair.publicKey, sealed, AAD),
    ).rejects.toThrow();
  });

  it("opens only with both secrets right: the KEM key and the X25519 key", async () => {
    const sender = party();
    const [kemSeed, authKey] = halves(party().privateKey);
    const recipient = keyPairFrom(kemSeed, authKey);
    const vaultKey = genKey();
    const sealed = await sealToPublicKey(sender.secret, recipient.publicKey, vaultKey, AAD);
    const open = (as: UserSecretKeyPair) =>
      unsealFromPublicKey(as, sender.keyPair.publicKey, sealed, AAD);

    expect(await open(recipient)).toEqual(vaultKey);
    await expect(open(keyPairFrom(genKey(), authKey))).rejects.toThrow();
    await expect(open(keyPairFrom(kemSeed, genKey()))).rejects.toThrow();
    // The right private key, but the recipient public key in the derivation isn't the one sealed to.
    await expect(
      open({ ...recipient, publicKey: keyPairFrom(kemSeed, genKey()).publicKey }),
    ).rejects.toThrow();
  });

  it("doesn't open as coming from another sender, or one with another half", async () => {
    // A server (or anyone) sealing with its own key can't pass it off as a member's.
    const sender = party();
    const forger = party();
    const recipient = party();
    const forged = await sealToPublicKey(forger.secret, recipient.keyPair.publicKey, genKey(), AAD);
    await expect(
      unsealFromPublicKey(recipient.secret, sender.keyPair.publicKey, forged, AAD),
    ).rejects.toThrow();

    const sealed = await sealToPublicKey(sender.secret, recipient.keyPair.publicKey, genKey(), AAD);
    const own = fromBase64(sender.keyPair.publicKey);
    const foreign = fromBase64(forger.keyPair.publicKey);
    for (const claimed of [
      concatBytes(own.subarray(0, 1216), foreign.subarray(1216)),
      concatBytes(foreign.subarray(0, 1216), own.subarray(1216)),
    ]) {
      await expect(
        unsealFromPublicKey(recipient.secret, toBase64(claimed), sealed, AAD),
      ).rejects.toThrow();
    }
  });

  it("doesn't open with another AAD", async () => {
    const sender = party();
    const recipient = party();
    const sealed = await sealToPublicKey(sender.secret, recipient.keyPair.publicKey, genKey(), AAD);
    await expect(
      unsealFromPublicKey(
        recipient.secret,
        sender.keyPair.publicKey,
        sealed,
        fromString("lutrel/vault-key/v1/vault-b/1"),
      ),
    ).rejects.toThrow();
  });

  it("rejects a change to any part of the box", async () => {
    const sender = party();
    const recipient = party();
    const sealed = fromBase64(
      await sealToPublicKey(sender.secret, recipient.keyPair.publicKey, genKey(), AAD),
    );
    // KEM ciphertext (ML-KEM part, X25519 part), nonce, ciphertext, tag.
    for (const index of [0, KEM_CT - 1, KEM_CT + 3, KEM_CT + 24 + 5, sealed.length - 1]) {
      const tampered = sealed.slice();
      tampered[index]! ^= 1;
      await expect(
        unsealFromPublicKey(recipient.secret, sender.keyPair.publicKey, toBase64(tampered), AAD),
      ).rejects.toThrow();
    }
  });

  it("refuses an X25519-only v1 box and v1 keys", async () => {
    const sender = party();
    const recipient = party();
    await expect(
      unsealFromPublicKey(
        recipient.secret,
        sender.keyPair.publicKey,
        toBase64(new Uint8Array(32 + 24 + 32 + 16)),
        AAD,
      ),
    ).rejects.toThrow("too short");
    const v1Key = toBase64(x25519.getPublicKey(genKey()));
    await expect(sealToPublicKey(sender.secret, v1Key, genKey(), AAD)).rejects.toThrow(
      "Unsupported public key",
    );
    const sealed = await sealToPublicKey(sender.secret, recipient.keyPair.publicKey, genKey(), AAD);
    await expect(unsealFromPublicKey(recipient.secret, v1Key, sealed, AAD)).rejects.toThrow(
      "Unsupported public key",
    );
  });

  it("refuses to seal to a low-order sender key half", async () => {
    const sender = party();
    const recipient = fromBase64(party().keyPair.publicKey);
    recipient.fill(0, 1216);
    await expect(
      sealToPublicKey(sender.secret, toBase64(recipient), genKey(), AAD),
    ).rejects.toThrow();
  });
});

describe("sealVaultKey / openSealedVaultKey", () => {
  it("opens only for its vault and key version", async () => {
    const sender = party();
    const recipient = party();
    const vaultKey = genKey();
    const sealed = await sealVaultKey(
      sender.secret,
      recipient.keyPair.publicKey,
      vaultKey,
      "vault-a",
      2,
    );
    expect(sealedVaultKeySchema.parse(sealed)).toBe(sealed);
    const open = (vaultId: string, keyVersion: number) =>
      openSealedVaultKey(recipient.secret, sender.keyPair.publicKey, sealed, vaultId, keyVersion);

    expect(await open("vault-a", 2)).toEqual(vaultKey);
    await expect(open("vault-b", 2)).rejects.toThrow();
    await expect(open("vault-a", 3)).rejects.toThrow();
  });
});

describe("publicKeyFingerprint", () => {
  it("is six groups of five digits", () => {
    const { publicKey } = createUserKeyPair(genKey());
    expect(publicKeyFingerprint(publicKey)).toMatch(/^\d{5}( \d{5}){5}$/);
  });

  it("is stable for a key and differs between keys", () => {
    const a = createUserKeyPair(genKey()).publicKey;
    const b = createUserKeyPair(genKey()).publicKey;
    expect(publicKeyFingerprint(a)).toBe(publicKeyFingerprint(a));
    expect(publicKeyFingerprint(a)).not.toBe(publicKeyFingerprint(b));
  });

  it("changes when either half of the key changes", () => {
    const key = fromBase64(createUserKeyPair(genKey()).publicKey);
    const fingerprint = publicKeyFingerprint(toBase64(key));
    for (const index of [0, 1215, 1216, key.length - 1]) {
      const changed = key.slice();
      changed[index]! ^= 1;
      expect(publicKeyFingerprint(toBase64(changed))).not.toBe(fingerprint);
    }
  });

  it("refuses an X25519-only v1 key", () => {
    expect(() => publicKeyFingerprint(toBase64(new Uint8Array(32).fill(9)))).toThrow(
      "Unsupported public key",
    );
  });

  it("matches a known vector (format pinned)", () => {
    expect(
      publicKeyFingerprint(toBase64(new Uint8Array(USER_PUBLIC_KEY_BYTES).fill(9))),
    ).toMatchInlineSnapshot(`"53590 50507 57023 85614 59611 60455"`);
  });
});

describe("sealAnonymous / openAnonymousSeal", () => {
  const name = fromString("Firefox on Linux");

  it("round-trips to the recipient's private key, fresh each time", async () => {
    const { keyPair, secret } = party();
    const a = await sealAnonymous(keyPair.publicKey, name, AAD);
    const b = await sealAnonymous(keyPair.publicKey, name, AAD);

    expect(a).not.toBe(b);
    expect(fromBase64(a)).toHaveLength(KEM_CT + 24 + name.length + 16);
    expect(await openAnonymousSeal(secret, a, AAD)).toEqual(name);
  });

  it("doesn't open with another private key, another AAD or tampered", async () => {
    const { keyPair, secret } = party();
    const sealed = await sealAnonymous(keyPair.publicKey, name, AAD);

    await expect(openAnonymousSeal(party().secret, sealed, AAD)).rejects.toThrow();
    await expect(openAnonymousSeal(secret, sealed, fromString("other"))).rejects.toThrow();
    for (const index of [0, KEM_CT - 1, KEM_CT + 3, fromBase64(sealed).length - 1]) {
      const tampered = fromBase64(sealed);
      tampered[index]! ^= 1;
      await expect(openAnonymousSeal(secret, toBase64(tampered), AAD)).rejects.toThrow();
    }
  });

  it("refuses a v1 key and a v1 box", async () => {
    const { secret } = party();
    await expect(sealAnonymous(toBase64(x25519.getPublicKey(genKey())), name, AAD)).rejects.toThrow(
      "Unsupported public key",
    );
    await expect(
      openAnonymousSeal(secret, toBase64(new Uint8Array(32 + 24 + 16 + 4)), AAD),
    ).rejects.toThrow("too short");
  });
});
