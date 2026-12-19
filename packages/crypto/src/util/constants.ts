import { fromString } from "@repo/util";

export const hkdfInfo = {
  sessionSecret: fromString("session-secret"),
  sessionAuth: fromString("session-auth"),
  emailHashKey: fromString("email-hash-key"),
  emailEncryptionKey: fromString("email-encryption-key"),
  recoveryRootKey: fromString("recovery-root-key"),
  recoveryAuth: fromString("recovery-auth"),
  sealKey: fromString("lutrel/seal/auth/v2"),
  biometricKek: fromString("biometric-kek"),
  opaqueFakeRecordKey: fromString("opaque-fake-record-key"),
  opaqueFakeKeySeed: fromString("opaque-fake-key-seed"),
  opaqueFakeMaskingKey: fromString("opaque-fake-masking-key"),
  totpSecret: fromString("totp-secret"),
  backupCode: fromString("backup-code"),
  opaquePassword: fromString("lutrel/opaque-password/v1"),
  opaquePasswordSecretKey: fromString("lutrel/opaque-password/secret-key/v1"),
  deviceSessionKey: fromString("lutrel/device-session/v1"),
  desktopDeviceKey: fromString("lutrel/desktop-device-key/v1"),
  anonymousSealKey: fromString("lutrel/seal/anonymous/v2"),
  deviceNameHashKey: fromString("lutrel/device-name-hash/v1"),
  emailCode: fromString("lutrel/email-code/v1"),
  mailDomain: fromString("lutrel/mail-domain/v1"),
  serverAccountKey: fromString("lutrel/server-account-key/v1"),
};

// OPAQUE binds it into every registration envelope: a different value breaks
// every existing account's login, so it is a protocol constant, not config.
export const OPAQUE_SERVER_IDENTITY = "lutrel";

export const SESSION_ID_HEADER = "x-session-id";
export const SESSION_TIMESTAMP_HEADER = "x-timestamp";
export const SESSION_SIGNATURE_HEADER = "x-signature";
export const SESSION_NONCE_HEADER = "x-nonce";
// Unsigned label of the client ("Firefox on macOS"), stored with a new session
// so the session list can tell devices apart. Display only.
export const DEVICE_NAME_HEADER = "x-device-name";
// The server cuts a longer name; clients shorten their own so the end that tells devices apart stays.
export const DEVICE_NAME_MAX_LENGTH = 64;
// UNAUTHORIZED message for a session signed out from elsewhere (another device
// revoked it, or the password changed): the client locks instead of going offline.
export const SESSION_SIGNED_OUT = "session_signed_out";

// SSE subscriptions can't send headers, so the same four values travel in
// tRPC `connectionParams` (query string). The client's connectionParams
// callback doesn't know the procedure, so the signature covers this fixed
// path and an empty input instead (tRPC also injects `lastEventId` into the
// input on reconnect, which the client can't predict).
export const SUBSCRIPTION_SIGNATURE_PATH = "subscription";
