import { genPasswordKek, needsPasswordKekRekey, wipe, wrapAccountKey } from "@repo/crypto";
import type { AccountKeyMaterial, PasswordKeySchema } from "@repo/schema";
import { secretsStore } from "@repo/store";
import { logError, toBase64 } from "@repo/util";
import { deriveArgon2InWorker } from "../util/derive-password-kek";
import { timed } from "../util/perf";
import { devicePasswordKekParams } from "./password-kek-params";

/**
 * This device's password wrap (ADR 0007): the unlocked account key under `password`, with a
 * fresh salt and the device's Argon2 params. It never leaves the device.
 */
export function wrapAccountKeyForPassword(password: string): Promise<PasswordKeySchema> {
  return derivePasswordWrap(password, (kek) => secretsStore.rewrapAccountKey(kek));
}

/** `wrapAccountKeyForPassword` for an account key that isn't unlocked (login, new vault, recovery). */
export function wrapGivenAccountKeyForPassword(
  password: string,
  accountKey: Uint8Array,
): Promise<PasswordKeySchema> {
  return derivePasswordWrap(password, (kek) => wrapAccountKey(kek, accountKey));
}

async function derivePasswordWrap(
  password: string,
  wrap: (passwordKek: Uint8Array) => [encryptedAccountKey: string, nonce: string],
): Promise<PasswordKeySchema> {
  const params = await devicePasswordKekParams();
  // In the worker (native: off the JS thread): the app stays responsive.
  const { passwordKek, passwordKekParams, passwordKekSaltData } = await timed(
    `argon2 wrap (t:${params.t} m:${params.m} p:${params.p})`,
    () => genPasswordKek(password, params, deriveArgon2InWorker),
  );
  try {
    const [encryptedAccountKey, accountKeyEncryptionNonce] = wrap(passwordKek);
    return {
      passwordKekParams,
      passwordKekSalt: toBase64(passwordKekSaltData),
      encryptedAccountKey,
      accountKeyEncryptionNonce,
    };
  } finally {
    wipe(passwordKek);
    wipe(passwordKekSaltData);
  }
}

/**
 * Wraps the unlocked account key again with this device's Argon2 params when the stored ones are
 * below the floor (`needsPasswordKekRekey`). On the device only, for every profile (ADR 0007 D3).
 *
 * @returns the material to store, or undefined when nothing changed. Best-effort: failures are
 * logged and retried at the next unlock.
 */
export async function rekeyIfBelowFloor(
  password: string,
  material: AccountKeyMaterial,
): Promise<AccountKeyMaterial | undefined> {
  if (!needsPasswordKekRekey(material.passwordKekParams)) return;

  try {
    const updated = await wrapAccountKeyForPassword(password);
    return { ...updated, userKeyPair: material.userKeyPair };
  } catch (e) {
    logError("Argon2 floor rekey failed (will retry next unlock)", e);
  }
}
