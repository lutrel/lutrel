import z from "zod";
import { canonicalBase64 } from "../base64-schema";
import { finishLoginOutputSchema } from "./login-schema";

/** COSE algorithm ids (IANA registry) of the device credentials the server can verify. */
export const COSE_ALG = { ES256: -7, EdDSA: -8, RS256: -257 } as const;

/**
 * The desktop app's Touch ID device key (ADR 0004): signs the challenge itself, no WebAuthn envelope.
 * In COSE's private-use range; -65537 (the Ed25519-only key) stays unused.
 */
export const DESKTOP_KEY_ALG = -65538;

/** Offered at enrollment in this order of preference (WebAuthn `pubKeyCredParams`). */
export const SUPPORTED_COSE_ALGS = [COSE_ALG.ES256, COSE_ALG.EdDSA, COSE_ALG.RS256] as const;

// A WebAuthn credential id is at most 1023 bytes.
const credentialIdSchema = canonicalBase64().min(1).max(1400);
const key32Schema = canonicalBase64().length(44);
// X-Wing: a 1216-byte public key, a 1120-byte ciphertext.
const kemPublicKeySchema = canonicalBase64().length(1624);
const kemCiphertextSchema = canonicalBase64().length(1496);

/** How long the server keeps a started device login waiting for its signed assertion. */
export const DEVICE_LOGIN_TTL_MS = 5 * 60_000;

export const startDeviceLoginInputSchema = z.object({ credentialId: credentialIdSchema });

export const startDeviceLoginOutputSchema = z.object({
  attemptId: z.uuid(),
  nonce: key32Schema,
  serverPublicKey: kemPublicKeySchema,
});

export const finishDeviceLoginInputSchema = z.object({
  attemptId: z.uuid(),
  clientCiphertext: kemCiphertextSchema,
  // A WebAuthn assertion has both; the desktop app's device key signs the challenge alone.
  authenticatorData: canonicalBase64().max(4096).optional(),
  clientDataJSON: canonicalBase64().max(4096).optional(),
  // The desktop proof is the longest: Ed25519 ‖ ML-DSA-65, 3373 bytes.
  signature: canonicalBase64().max(4500),
  authSalt: key32Schema,
});

export const finishDeviceLoginOutputSchema = finishLoginOutputSchema;

export const registerDeviceCredentialInputSchema = z.object({
  credentialId: credentialIdSchema,
  // The desktop key is the longest: Ed25519 ‖ ML-DSA-65, 1984 bytes.
  publicKey: canonicalBase64().max(2648),
  // COSE algorithm; the server verifies only `SUPPORTED_COSE_ALGS` and `DESKTOP_KEY_ALG`.
  algorithm: z.int32(),
});

export const deviceCredentialInputSchema = z.object({ credentialId: credentialIdSchema });
