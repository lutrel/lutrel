import { generateKeyPairSync, sign } from "node:crypto";
import {
  desktopDeviceKey,
  desktopDeviceLoginMessage,
  desktopDevicePublicKey,
  signDesktopDeviceLogin,
} from "@repo/crypto";
import { COSE_ALG, DESKTOP_KEY_ALG } from "@repo/schema";
import { fromBase64 } from "@repo/util";
import { describe, expect, it } from "vitest";
import { fakeAuthenticator } from "../../test/setup/fake-authenticator";
import {
  credentialKey,
  isSupportedPublicKey,
  verifyAssertion,
  verifyDeviceProof,
} from "./webauthn";

const challenge = new Uint8Array(32).fill(7);
const CHROME = `chrome-extension://${"a".repeat(32)}`;
const FIREFOX = `moz-extension://${"p".repeat(64)}`;
const origins = new Map([
  ["http://localhost:8080", "localhost"],
  ["https://vault.example.com", "vault.example.com"],
  [CHROME, "vault.example.com"],
  [FIREFOX, "vault.example.com"],
]);

function check(
  authenticator: ReturnType<typeof fakeAuthenticator>,
  assertion: ReturnType<ReturnType<typeof fakeAuthenticator>["assert"]>,
  { signCount = 0, expected = challenge } = {},
) {
  return verifyAssertion(
    {
      authenticatorData: fromBase64(assertion.authenticatorData),
      clientDataJSON: fromBase64(assertion.clientDataJSON),
      signature: fromBase64(assertion.signature),
    },
    {
      publicKey: fromBase64(authenticator.publicKey),
      algorithm: authenticator.algorithm,
      signCount,
    },
    { challenge: expected, origins },
  );
}

describe("verifyAssertion", () => {
  it.each(["ec", "ed25519", "rsa"] as const)("accepts a valid %s assertion", (type) => {
    const authenticator = fakeAuthenticator(type);
    expect(check(authenticator, authenticator.assert(challenge))).toEqual({
      ok: true,
      signCount: 1,
    });
  });

  it("refuses another challenge", () => {
    const authenticator = fakeAuthenticator();
    const result = check(authenticator, authenticator.assert(new Uint8Array(32).fill(8)));
    expect(result).toEqual({ ok: false, reason: "challenge" });
  });

  it("refuses an origin the app isn't served from", () => {
    const authenticator = fakeAuthenticator();
    const assertion = authenticator.assert(challenge, { origin: "https://evil.example" });
    expect(check(authenticator, assertion)).toEqual({ ok: false, reason: "origin" });
  });

  it.each(["http://localhost:3000", "https://localhost:8080", "http://vault.example.com"])(
    "refuses %s: an allowed host on another scheme or port",
    (origin) => {
      const authenticator = fakeAuthenticator();
      const assertion = authenticator.assert(challenge, { origin });
      expect(check(authenticator, assertion)).toEqual({ ok: false, reason: "origin" });
    },
  );

  it("refuses authenticator data for another relying party", () => {
    const authenticator = fakeAuthenticator();
    const assertion = authenticator.assert(challenge, { rpId: "vault.example.com" });
    expect(check(authenticator, assertion)).toEqual({ ok: false, reason: "rp_id" });
  });

  it.each([CHROME, FIREFOX])(
    "accepts the extension origin %s with the configured rpId, the web app's host",
    (origin) => {
      const authenticator = fakeAuthenticator();
      const assertion = authenticator.assert(challenge, { origin, rpId: "vault.example.com" });
      expect(check(authenticator, assertion)).toEqual({ ok: true, signCount: 1 });
    },
  );

  it("takes the rpId from the configuration, never from the origin's host", () => {
    const authenticator = fakeAuthenticator();
    const own = authenticator.assert(challenge, { origin: CHROME, rpId: "a".repeat(32) });
    expect(check(authenticator, own)).toEqual({ ok: false, reason: "rp_id" });
    const local = authenticator.assert(challenge, { origin: CHROME, rpId: "localhost" });
    expect(check(authenticator, local)).toEqual({ ok: false, reason: "rp_id" });
  });

  it("refuses an extension origin that isn't configured", () => {
    const authenticator = fakeAuthenticator();
    const assertion = authenticator.assert(challenge, {
      origin: `chrome-extension://${"b".repeat(32)}`,
      rpId: "vault.example.com",
    });
    expect(check(authenticator, assertion)).toEqual({ ok: false, reason: "origin" });
  });

  it("requires user verification", () => {
    const authenticator = fakeAuthenticator();
    const assertion = authenticator.assert(challenge, { flags: 0x01 });
    expect(check(authenticator, assertion)).toEqual({ ok: false, reason: "user_verification" });
  });

  it("refuses a signature by another key", () => {
    const authenticator = fakeAuthenticator();
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
    const assertion = authenticator.assert(challenge, { key: other });
    expect(check(authenticator, assertion)).toEqual({ ok: false, reason: "signature" });
  });

  it("refuses a signature counter that didn't grow (cloned credential)", () => {
    const authenticator = fakeAuthenticator();
    const assertion = authenticator.assert(challenge, { signCount: 5 });
    expect(check(authenticator, assertion, { signCount: 5 })).toEqual({
      ok: false,
      reason: "sign_count",
    });
  });

  it("accepts an authenticator that doesn't count", () => {
    const authenticator = fakeAuthenticator();
    const assertion = authenticator.assert(challenge, { signCount: 0 });
    expect(check(authenticator, assertion)).toEqual({ ok: true, signCount: 0 });
  });
});

describe("credentialKey", () => {
  it("refuses a key that doesn't match its algorithm", () => {
    const ec = fakeAuthenticator("ec");
    expect(credentialKey(fromBase64(ec.publicKey), COSE_ALG.ES256)).toBeDefined();
    expect(credentialKey(fromBase64(ec.publicKey), COSE_ALG.RS256)).toBeUndefined();
    expect(credentialKey(fromBase64(ec.publicKey), COSE_ALG.EdDSA)).toBeUndefined();
  });

  it("refuses garbage and short RSA keys", () => {
    expect(credentialKey(new Uint8Array(10), COSE_ALG.ES256)).toBeUndefined();
    const short = generateKeyPairSync("rsa", { modulusLength: 1024 }).publicKey;
    expect(
      credentialKey(new Uint8Array(short.export({ format: "der", type: "spki" })), COSE_ALG.RS256),
    ).toBeUndefined();
  });
});

describe("verifyDeviceProof", () => {
  async function desktopKey(seed = 9) {
    const key = await desktopDeviceKey(new Uint8Array(32).fill(seed));
    const credential = {
      publicKey: fromBase64(desktopDevicePublicKey(key)),
      algorithm: DESKTOP_KEY_ALG,
      signCount: 0,
    };
    return { key, credential };
  }

  it("accepts the desktop device key's two signatures over the challenge", async () => {
    const { key, credential } = await desktopKey();
    const signature = fromBase64(signDesktopDeviceLogin(key, challenge));
    expect(verifyDeviceProof({ signature }, credential, { challenge, origins })).toEqual({
      ok: true,
      signCount: 0,
    });
  });

  it("refuses the desktop key's signature over another challenge or by another key", async () => {
    const { key, credential } = await desktopKey();
    const other = await desktopKey(8);
    const wrongChallenge = fromBase64(signDesktopDeviceLogin(key, new Uint8Array(32).fill(8)));
    const wrongKey = fromBase64(signDesktopDeviceLogin(other.key, challenge));
    for (const signature of [wrongChallenge, wrongKey, new Uint8Array(3373)])
      expect(verifyDeviceProof({ signature }, credential, { challenge, origins })).toEqual({
        ok: false,
        reason: "signature",
      });
  });

  it("refuses a desktop login when either signature is missing or wrong", async () => {
    const { key, credential } = await desktopKey();
    const good = fromBase64(signDesktopDeviceLogin(key, challenge));
    const bad = fromBase64(signDesktopDeviceLogin((await desktopKey(8)).key, challenge));
    const join = (ed25519: Uint8Array, mlDsa: Uint8Array) =>
      new Uint8Array([...ed25519.subarray(0, 64), ...mlDsa.subarray(64)]);
    const proofs = {
      "wrong Ed25519": join(bad, good),
      "wrong ML-DSA": join(good, bad),
      "no Ed25519": good.slice(64),
      "no ML-DSA": good.slice(0, 64),
    };
    expect(join(good, good)).toEqual(new Uint8Array(good));
    for (const [name, signature] of Object.entries(proofs))
      expect(verifyDeviceProof({ signature }, credential, { challenge, origins }), name).toEqual({
        ok: false,
        reason: "signature",
      });
  });

  it("refuses the Ed25519-only device key of an earlier enrollment, in any form", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const credential = {
      publicKey: new Uint8Array(publicKey.export({ format: "der", type: "spki" })),
      algorithm: -65537,
      signCount: 0,
    };
    const signature = new Uint8Array(sign(null, desktopDeviceLoginMessage(challenge), privateKey));
    const expected = { challenge, origins };
    expect(verifyDeviceProof({ signature }, credential, expected).ok).toBe(false);
    const relabelled = { ...credential, algorithm: DESKTOP_KEY_ALG };
    expect(verifyDeviceProof({ signature }, relabelled, expected).ok).toBe(false);
    const envelope = fakeAuthenticator("ed25519").assert(challenge, { key: privateKey });
    const proof = {
      authenticatorData: fromBase64(envelope.authenticatorData),
      clientDataJSON: fromBase64(envelope.clientDataJSON),
      signature: fromBase64(envelope.signature),
    };
    expect(verifyDeviceProof(proof, credential, expected)).toEqual({ ok: false, reason: "key" });
  });

  it("refuses a WebAuthn envelope for a desktop key: its holder can sign any bytes", async () => {
    const { key, credential } = await desktopKey();
    const proof = {
      authenticatorData: new Uint8Array(37),
      clientDataJSON: new Uint8Array(2),
      signature: fromBase64(signDesktopDeviceLogin(key, challenge)),
    };
    expect(verifyDeviceProof(proof, credential, { challenge, origins })).toEqual({
      ok: false,
      reason: "assertion",
    });
    expect(verifyAssertion(proof, credential, { challenge, origins })).toEqual({
      ok: false,
      reason: "key",
    });
  });

  it("refuses a bare signature for a WebAuthn credential", () => {
    const authenticator = fakeAuthenticator("ed25519");
    const { signature } = authenticator.assert(challenge);
    const credential = {
      publicKey: fromBase64(authenticator.publicKey),
      algorithm: authenticator.algorithm,
      signCount: 0,
    };
    expect(
      verifyDeviceProof({ signature: fromBase64(signature) }, credential, { challenge, origins }),
    ).toEqual({ ok: false, reason: "assertion" });
  });

  it("passes a WebAuthn credential's assertion on to verifyAssertion", () => {
    const authenticator = fakeAuthenticator();
    const assertion = authenticator.assert(challenge);
    const proof = {
      authenticatorData: fromBase64(assertion.authenticatorData),
      clientDataJSON: fromBase64(assertion.clientDataJSON),
      signature: fromBase64(assertion.signature),
    };
    const credential = {
      publicKey: fromBase64(authenticator.publicKey),
      algorithm: authenticator.algorithm,
      signCount: 0,
    };
    expect(verifyDeviceProof(proof, credential, { challenge, origins })).toEqual({
      ok: true,
      signCount: 1,
    });
  });
});

describe("isSupportedPublicKey", () => {
  it("takes a WebAuthn key of its algorithm only", () => {
    const ec = fakeAuthenticator("ec");
    expect(isSupportedPublicKey(fromBase64(ec.publicKey), COSE_ALG.ES256)).toBe(true);
    expect(isSupportedPublicKey(fromBase64(ec.publicKey), COSE_ALG.EdDSA)).toBe(false);
  });

  it("takes a desktop device key with both halves only", async () => {
    const key = await desktopDeviceKey(new Uint8Array(32).fill(9));
    const publicKey = fromBase64(desktopDevicePublicKey(key));
    expect(isSupportedPublicKey(publicKey, DESKTOP_KEY_ALG)).toBe(true);
    expect(isSupportedPublicKey(publicKey.slice(0, 32), DESKTOP_KEY_ALG)).toBe(false);
    const ed25519 = fakeAuthenticator("ed25519");
    expect(isSupportedPublicKey(fromBase64(ed25519.publicKey), DESKTOP_KEY_ALG)).toBe(false);
    expect(isSupportedPublicKey(publicKey, COSE_ALG.EdDSA)).toBe(false);
  });
});
