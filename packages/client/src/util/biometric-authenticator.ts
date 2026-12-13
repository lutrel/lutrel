import {
  authenticateBiometric,
  type BiometricKeyMaterial,
  type DeviceAssertion,
  type EnrolledBiometric,
  enrollBiometric,
} from "@repo/crypto";

/**
 * What a biometric enrollment stands on: WebAuthn PRF by default, the desktop app's Touch ID keychain
 * item once its shell hands that over (`apps/web/src/lib/desktop-shell.ts`, docs/architecture/auth.md).
 * Either prompt also signs device logins: a linked profile's enrollment registers its
 * `devicePublicKey` with the server.
 */
export type BiometricAuthenticator = {
  enroll(
    accountKey: Uint8Array,
    profile: { profileId: string; userName: string },
  ): Promise<EnrolledBiometric>;
  /** Throws `BiometricGoneError` when the OS dropped what the enrollment stands on. */
  authenticate(
    material: BiometricKeyMaterial,
    request: { profileId: string; challenge?: Uint8Array },
  ): Promise<{ accountKey: Uint8Array; assertion?: DeviceAssertion }>;
  /** Drops the platform's side of the profile's enrollment; the stored material goes separately. */
  forget(profileId: string): Promise<void>;
};

/** The enrollment can never open again (the desktop app: the enrolled fingerprints changed). */
export class BiometricGoneError extends Error {
  constructor() {
    super("The biometric unlock is gone");
    this.name = "BiometricGoneError";
  }
}

const webAuthn: BiometricAuthenticator = {
  enroll: (accountKey, { userName }) => enrollBiometric(accountKey, { rpName: "Lutrel", userName }),
  authenticate: (material, { challenge }) => authenticateBiometric(material, challenge),
  forget: async () => undefined,
};

let current = webAuthn;

/** `null` goes back to WebAuthn. */
export function setBiometricAuthenticator(next: BiometricAuthenticator | null) {
  current = next ?? webAuthn;
}

export function biometricAuthenticator(): BiometricAuthenticator {
  return current;
}
