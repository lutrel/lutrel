import { RegistrationRecord } from "@cloudflare/opaque-ts";
import { hkdf, normalizeEmail, opaqueConfig, signHmac } from "@repo/crypto";
import { serverKey } from "../opaque";
import { memoizeAsync } from "../util/general";

/**
 * Stand-in registration record for emails with no account, so `startLogin`
 * answers unknown users with a well-formed KE2 instead of UNAUTHORIZED
 * (RFC 9807 §10.9, client enumeration). Mirrors `RegistrationRecord.createFake`,
 * but derived from a server secret + the email instead of fresh randomness,
 * so repeated probes for the same email return consistent-looking responses.
 * The client's `authFinish` then fails exactly like a wrong password.
 * `startLogin` builds it for known emails too, so both take as long.
 */
const getFakeRecordKey = memoizeAsync(() => hkdf(serverKey, "opaqueFakeRecordKey"));

export async function fakeRegistrationRecord(email: string): Promise<RegistrationRecord> {
  const emailSecret = await signHmac(await getFakeRecordKey(), normalizeEmail(email));

  const keySeed = await hkdf(
    emailSecret,
    "opaqueFakeKeySeed",
    undefined,
    opaqueConfig.constants.Nseed,
  );
  const maskingKey = await hkdf(
    emailSecret,
    "opaqueFakeMaskingKey",
    undefined,
    opaqueConfig.hash.Nh,
  );
  const { public_key } = await opaqueConfig.ake.deriveAuthKeyPair(keySeed);

  // `Envelope` isn't exported; like createFake, use an all-zero envelope
  // (it only ever travels encrypted under the masking key).
  const envelopeSize =
    RegistrationRecord.sizeSerialized(opaqueConfig) - public_key.length - maskingKey.length;
  return RegistrationRecord.deserialize(opaqueConfig, [
    ...public_key,
    ...maskingKey,
    ...new Uint8Array(envelopeSize),
  ]);
}
