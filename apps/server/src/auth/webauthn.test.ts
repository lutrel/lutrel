import { generateKeyPairSync } from "node:crypto";
import { desktopDeviceKey, desktopDevicePublicKey, signDesktopDeviceLogin } from "@repo/crypto";
import { COSE_ALG, DESKTOP_KEY_ALG } from "@repo/schema";
import { fromBase64 } from "@repo/util";
import { describe, expect, it } from "vitest";
import { fakeAuthenticator } from "../../test/setup/fake-authenticator";
import { credentialKey, verifyAssertion, verifyDeviceProof } from "./webauthn";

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

  it("accepts the desktop device key's signature over the challenge", async () => {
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
    for (const signature of [wrongChallenge, wrongKey, new Uint8Array(64)])
      expect(verifyDeviceProof({ signature }, credential, { challenge, origins })).toEqual({
        ok: false,
        reason: "signature",
      });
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

describe("credentialKey, desktop device key", () => {
  it("takes an Ed25519 key only", async () => {
    const key = await desktopDeviceKey(new Uint8Array(32).fill(9));
    expect(credentialKey(fromBase64(desktopDevicePublicKey(key)), DESKTOP_KEY_ALG)).toBeDefined();
    const ec = fakeAuthenticator("ec");
    expect(credentialKey(fromBase64(ec.publicKey), DESKTOP_KEY_ALG)).toBeUndefined();
  });
});
