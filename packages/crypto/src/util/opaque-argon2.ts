import { argon2idAsync } from "./argon2-impl";

/**
 * OPAQUE's key-stretching function (ADR 0002): Argon2id at the password KEK floor, fixed so every
 * device of an account, and an unknown email, derives alike. A change breaks every registration.
 * Salt and output follow RFC 9807's Argon2id: 16 zero bytes, Nh (48 for P-384) bytes.
 */
export const OPAQUE_KSF_PARAMS = { t: 3, m: 64 * 1024, p: 4, dkLen: 48 } as const;

export const OPAQUE_KSF_SALT_BYTES = 16;

export function opaqueArgon2(input: Uint8Array): Promise<Uint8Array> {
  return argon2idAsync(input, new Uint8Array(OPAQUE_KSF_SALT_BYTES), OPAQUE_KSF_PARAMS);
}
