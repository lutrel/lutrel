import { SUPPORTED_COSE_ALGS } from "@repo/schema";
import { fromBase64, toBase64 } from "@repo/util";
import { hkdf } from "./hash";
import { unwrapAccountKey, wrapAccountKey } from "./user-keys";
import { wipe } from "./util/secrets-utils";

export const BIOMETRIC_REQUIRED_KEY = [
  "biometricEncryptedAccountKey",
  "biometricNonce",
  "credentialId",
  "prfSalt",
] as const;

export const BIOMETRIC_KEY = [...BIOMETRIC_REQUIRED_KEY, "biometricDeviceLogin"] as const;

/** `biometricDeviceLogin`: set once the server holds the credential's public key (linked profiles),
 * so the same prompt also logs in to the server. */
export type BiometricKeyMaterial = Record<(typeof BIOMETRIC_REQUIRED_KEY)[number], string> & {
  biometricDeviceLogin?: string;
};

/** The credential's public key (SPKI, base64) and its COSE algorithm, for the server. */
export type DeviceCredentialPublicKey = { publicKey: string; algorithm: number };

export type EnrolledBiometric = {
  material: BiometricKeyMaterial;
  /** Undefined when the browser can't hand out the public key. */
  devicePublicKey?: DeviceCredentialPublicKey;
};

/** What the server verifies of a device login, base64: a WebAuthn assertion, or only the signatures
 * of the desktop app's device key (`signDesktopDeviceLogin`). */
export type DeviceAssertion = {
  authenticatorData?: string;
  clientDataJSON?: string;
  signature: string;
};

// WebAuthn PRF extension types (not yet in lib.dom.d.ts)
type PRFValues = { first: ArrayBuffer };
type PRFExtensionInput = { eval: PRFValues };
type PRFExtensionCreateResult = { enabled?: boolean; results?: { first: ArrayBuffer } };
type PRFExtensionGetResult = { results?: { first: ArrayBuffer } };

type ClientCapabilities = Partial<
  Record<"userVerifyingPlatformAuthenticator" | "extension:prf", boolean>
>;
type CredentialWithCapabilities = typeof PublicKeyCredential & {
  getClientCapabilities?: () => Promise<ClientCapabilities>;
};

/** A user-verifying platform authenticator and, where reported, PRF. Without
 * `getClientCapabilities` PRF support can't be told upfront; enrolling then fails cleanly. */
export async function isPrfSupported(): Promise<boolean> {
  if (typeof window === "undefined" || !window.PublicKeyCredential) return false;
  const credential = window.PublicKeyCredential as CredentialWithCapabilities;
  try {
    const capabilities = await credential.getClientCapabilities?.();
    if (capabilities?.["extension:prf"] === false) return false;
    if (capabilities?.userVerifyingPlatformAuthenticator !== undefined)
      return capabilities.userVerifyingPlatformAuthenticator;
    return await credential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

function relyingPartyId() {
  return window.location.hostname;
}

export type BiometricEnrollOptions = {
  /** Shown by the OS next to the credential. */
  rpName: string;
  /** Tells the credentials of several profiles on one device apart. */
  userName: string;
};

/** The WebAuthn side of an enrollment: a new platform credential and its PRF output (secret: it
 * opens the account key once wrapped). `rpId`: this page's host unless given (the extension's). */
export async function createPrfCredential({
  rpName,
  userName,
  rpId = relyingPartyId(),
}: BiometricEnrollOptions & { rpId?: string }): Promise<PrfCredential> {
  const prfSalt = crypto.getRandomValues(new Uint8Array(32));

  const credential = (await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { id: rpId, name: rpName },
      user: {
        id: crypto.getRandomValues(new Uint8Array(16)),
        name: userName,
        displayName: userName,
      },
      pubKeyCredParams: SUPPORTED_COSE_ALGS.map((alg) => ({ alg, type: "public-key" })),
      authenticatorSelection: {
        authenticatorAttachment: "platform",
        userVerification: "required",
        residentKey: "discouraged",
      },
      extensions: {
        prf: { eval: { first: prfSalt.buffer as ArrayBuffer } } as PRFExtensionInput,
      } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;

  if (!credential) throw new Error("WebAuthn credential creation cancelled");

  const credentialId = toBase64(new Uint8Array(credential.rawId));
  const createExtensions = credential.getClientExtensionResults() as Record<string, unknown>;
  const prfResult = createExtensions.prf as PRFExtensionCreateResult | undefined;

  let prfOutput: ArrayBuffer;
  if (prfResult?.results?.first) {
    // PRF result returned directly from create (some browsers)
    prfOutput = prfResult.results.first;
  } else if (prfResult?.enabled !== false) {
    // Need a separate get() call to obtain PRF output
    ({ prfOutput } = await getPrfOutput(
      { credentialId, prfSalt: toBase64(prfSalt) },
      { rpId, missing: "PRF extension not supported by this authenticator" },
    ));
  } else {
    throw new Error("PRF extension not supported by this authenticator");
  }
  return {
    credentialId,
    prfSalt: toBase64(prfSalt),
    prfOutput,
    devicePublicKey: credentialPublicKey(credential),
  };
}

/** A new platform credential's id, PRF salt and PRF output; `devicePublicKey` is undefined when
 * the browser can't hand out the public key. */
export type PrfCredential = {
  credentialId: string;
  prfSalt: string;
  prfOutput: ArrayBuffer;
  devicePublicKey?: DeviceCredentialPublicKey;
};

/** The material to store for an enrollment: the account key wrapped with the KEK of the PRF
 * output, which is wiped. */
export async function wrapAccountKeyWithPrf(
  accountKey: Uint8Array,
  {
    credentialId,
    prfSalt,
    prfOutput,
  }: Omit<PrfCredential, "devicePublicKey" | "prfOutput"> & { prfOutput: PrfOutput },
): Promise<BiometricKeyMaterial> {
  const biometricKek = await biometricKekFrom(prfOutput);
  let wrapped: [string, string];
  try {
    wrapped = wrapAccountKey(biometricKek, accountKey);
  } finally {
    wipe(biometricKek);
  }
  const [biometricEncryptedAccountKey, biometricNonce] = wrapped;
  return { biometricEncryptedAccountKey, biometricNonce, credentialId, prfSalt };
}

/** Stores only the account key, wrapped with the PRF output; server login uses the credential
 * (`devicePublicKey`), never a stored password equivalent (docs/architecture/auth.md). */
export async function enrollBiometric(
  accountKey: Uint8Array,
  options: BiometricEnrollOptions,
): Promise<EnrolledBiometric> {
  const { devicePublicKey, ...credential } = await createPrfCredential(options);
  return { material: await wrapAccountKeyWithPrf(accountKey, credential), devicePublicKey };
}

/** The browser's PRF output, or a view of one (bytes decoded from extension messaging). */
export type PrfOutput = ArrayBuffer | ArrayBufferView;

/** Wipes the PRF output, which opens the account key as much as the KEK does: the browser's buffer,
 * not a copy (packages/crypto/CLAUDE.md, Key buffers). */
export async function biometricKekFrom(prfOutput: PrfOutput): Promise<Uint8Array> {
  const bytes = ArrayBuffer.isView(prfOutput)
    ? new Uint8Array(prfOutput.buffer, prfOutput.byteOffset, prfOutput.byteLength)
    : new Uint8Array(prfOutput);
  try {
    return await hkdf(bytes, "biometricKek");
  } finally {
    wipe(bytes);
  }
}

function credentialPublicKey(
  credential: PublicKeyCredential,
): DeviceCredentialPublicKey | undefined {
  const response = credential.response as Partial<AuthenticatorAttestationResponse>;
  const publicKey = response.getPublicKey?.();
  const algorithm = response.getPublicKeyAlgorithm?.();
  if (!publicKey || algorithm === undefined) return undefined;
  return { publicKey: toBase64(new Uint8Array(publicKey)), algorithm };
}

/** What the WebAuthn prompt needs of an enrollment: neither opens anything without the authenticator. */
export type BiometricPromptMaterial = Pick<BiometricKeyMaterial, "credentialId" | "prfSalt">;

/**
 * The WebAuthn side of an unlock: the PRF output (secret, the caller hands it to
 * `unwrapAccountKeyWithPrf`) and, for a `challenge`, the signed assertion. `rpId`: this page's
 * host unless given (the extension's).
 */
export async function getPrfOutput(
  { credentialId, prfSalt }: BiometricPromptMaterial,
  {
    rpId = relyingPartyId(),
    challenge,
    missing = "PRF extension not supported",
  }: { rpId?: string; challenge?: Uint8Array; missing?: string } = {},
): Promise<{ prfOutput: ArrayBuffer; assertion?: DeviceAssertion }> {
  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge: (challenge ?? crypto.getRandomValues(new Uint8Array(32))).slice()
        .buffer as ArrayBuffer,
      rpId,
      allowCredentials: [
        { id: fromBase64(credentialId).buffer as ArrayBuffer, type: "public-key" },
      ],
      userVerification: "required",
      extensions: {
        prf: { eval: { first: fromBase64(prfSalt).buffer as ArrayBuffer } } as PRFExtensionInput,
      } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;

  if (!assertion) throw new Error("Biometric authentication cancelled");

  const extensions = assertion.getClientExtensionResults() as Record<string, unknown>;
  const prfResult = extensions.prf as PRFExtensionGetResult | undefined;
  if (!prfResult?.results?.first) throw new Error(missing);
  const prfOutput = prfResult.results.first;

  if (!challenge) return { prfOutput };
  const response = assertion.response as AuthenticatorAssertionResponse;
  return {
    prfOutput,
    assertion: {
      authenticatorData: toBase64(new Uint8Array(response.authenticatorData)),
      clientDataJSON: toBase64(new Uint8Array(response.clientDataJSON)),
      signature: toBase64(new Uint8Array(response.signature)),
    },
  };
}

/** Opens the account key with the PRF output, which is wiped. */
export async function unwrapAccountKeyWithPrf(
  material: BiometricKeyMaterial,
  prfOutput: PrfOutput,
): Promise<Uint8Array> {
  const biometricKek = await biometricKekFrom(prfOutput);
  try {
    return unwrapAccountKey(
      biometricKek,
      material.biometricEncryptedAccountKey,
      material.biometricNonce,
    );
  } finally {
    wipe(biometricKek);
  }
}

/** One prompt opens the account key and, for a device login's `challenge` (`deviceLoginChallenge`),
 * returns the signed assertion for the server (docs/architecture/auth.md). */
export async function authenticateBiometric(
  material: BiometricKeyMaterial,
  challenge?: Uint8Array,
): Promise<{ accountKey: Uint8Array; assertion?: DeviceAssertion }> {
  const { prfOutput, assertion } = await getPrfOutput(material, { challenge });
  const accountKey = await unwrapAccountKeyWithPrf(material, prfOutput);
  return assertion ? { accountKey, assertion } : { accountKey };
}
