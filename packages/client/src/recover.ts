import {
  deriveRecoveryAuthKey,
  generateRecoveryKeys,
  normalizeEmail,
  openPendingRecovery,
  type SecretKey,
  sealPendingRecovery,
  unwrapAccountKeyWithRecoveryKey,
  wipe,
  wrapAccountKeyForServer,
} from "@repo/crypto";
import {
  type AccountKeyMaterial,
  type MemberVault,
  type PendingRecovery,
  pendingRecoverySchema,
  type RecoveryKeySchema,
  type RecoveryWrapSchema,
  type SealedPendingRecovery,
  type ServerKeyWrap,
} from "@repo/schema";
import type { AppRouter } from "@repo/types";
import { fromBase64, fromString, toBase64 } from "@repo/util";
import type { TRPCClient } from "@trpc/client";
import { wrapGivenAccountKeyForPassword } from "./account/rekey-password-keys";
import { assertOpensPersonalVault } from "./account/verify-server-keyring";
import { LoginThrottledError, LoginUnreachableError } from "./login";
import { opaqueInput, opaqueInputFor, registerOpaque } from "./opaque";
import { isServerAnswer, isServerError, isThrottled } from "./util/trpc-errors";

export type RecoveryTRPCClient = Pick<TRPCClient<AppRouter>, "recovery">;

/** The entered recovery key isn't a well-formed key (typo, truncated paste). */
export class RecoveryKeyInvalidError extends Error {
  override message = "RecoveryKeyInvalidError";
}

/**
 * The recovery key opens its wrap, but not to the key of this vault: the
 * stored key material is inconsistent. Nothing may be overwritten with it.
 */
class LocalRecoveryMismatchError extends Error {
  override message = "LocalRecoveryMismatchError";
}

/** Wrong email / recovery key, expired attempt, or a server-side failure before the commit. */
export class RecoveryFailedError extends Error {
  override message = "RecoveryFailedError";
}

/** No answer about the finish: the server may or may not have taken the reset. */
export class RecoveryUnconfirmedError extends Error {
  override message = "RecoveryUnconfirmedError";
}

const RECOVERY_KEY_BYTES = 32;

/**
 * Parse a recovery key as displayed at registration (base64 of 32 bytes).
 * Whitespace is ignored so line-wrapped or spaced pastes still work.
 */
export function parseRecoveryKey(input: string): Uint8Array {
  const compact = input.replace(/\s+/g, "");
  let bytes: Uint8Array;
  try {
    bytes = fromBase64(compact);
  } catch {
    throw new RecoveryKeyInvalidError();
  }
  if (bytes.length !== RECOVERY_KEY_BYTES) {
    wipe(bytes);
    throw new RecoveryKeyInvalidError();
  }
  return bytes;
}

/**
 * Rewraps the same account key, so vault keys and records stay; see docs/architecture/auth.md (Recovery).
 * The device's password wrap comes with the next login (ADR 0007 D3).
 *
 * `newRecoveryKey` was saved by the user before this call (ADR 0008 rule 2); it replaces the old
 * one, is never sent to the server, and is the caller's to wipe. `onRecoveryWrap` gets its wrap
 * before the finish, whose answer may be lost.
 */
export async function recoverAccount(
  trpc: RecoveryTRPCClient,
  rawEmail: string,
  rawRecoveryKey: string,
  newPassword: string,
  newRecoveryKey: Uint8Array,
  secretKey?: SecretKey,
  onRecoveryWrap?: (recovery: RecoveryWrapSchema) => void,
): Promise<void> {
  const email = normalizeEmail(rawEmail);
  const recoveryKey = parseRecoveryKey(rawRecoveryKey);
  let accountKey: Uint8Array | undefined;
  let exportKey: Uint8Array | undefined;
  // Copied before the first await: a caller unmounting wipes its buffer.
  const nextKey = newRecoveryKey.slice();

  try {
    const registered = await registerOpaque(
      await opaqueInputFor(newPassword, email, secretKey),
      email,
      async (registrationRequest) => {
        const recoveryAuthKey = await deriveRecoveryAuthKey(recoveryKey);
        let reply: Awaited<ReturnType<RecoveryTRPCClient["recovery"]["startRecovery"]["mutate"]>>;
        try {
          reply = await trpc.recovery.startRecovery.mutate({
            email,
            recoveryAuthKey: toBase64(recoveryAuthKey),
            registrationRequest,
          });
        } catch (err) {
          if (isThrottled(err)) throw new LoginThrottledError();
          throw new RecoveryFailedError();
        } finally {
          wipe(recoveryAuthKey);
        }
        // Here, before registerFinish runs the KSF: a key set that doesn't open fails at once.
        try {
          accountKey = await unwrapAccountKeyWithRecoveryKey(recoveryKey, reply.recoveryKeys);
        } catch {
          // Verifier matched but the wrap doesn't — corrupt or tampered key set.
          throw new RecoveryFailedError();
        }
        return reply;
      },
      () => new RecoveryFailedError(),
    );
    exportKey = registered.exportKey;
    if (!accountKey) throw new RecoveryFailedError();

    const serverKeyWrap = await wrapAccountKeyForServer(exportKey, accountKey);
    const recovery = await wrapRecovery(accountKey, nextKey);
    onRecoveryWrap?.(recovery);

    try {
      await trpc.recovery.finishRecovery.mutate({
        email,
        attemptId: registered.reply.attemptId,
        registrationRecord: registered.registrationRecord,
        userKeys: { ...recovery, ...serverKeyWrap },
      });
    } catch (err) {
      const failure = recoveryRequestFailure(err);
      throw failure instanceof LoginUnreachableError ? new RecoveryUnconfirmedError() : failure;
    }
  } finally {
    wipe(nextKey);
    wipe(recoveryKey);
    if (accountKey) wipe(accountKey);
    if (exportKey) wipe(exportKey);
  }
}

/**
 * Check a recovery key against a recovery wrap on the device, before a
 * new password is asked for. Throws `RecoveryKeyInvalidError` (malformed key)
 * or `RecoveryFailedError` (the key doesn't open the wrap).
 */
export async function checkLocalRecoveryKey(
  recovery: RecoveryWrapSchema,
  rawRecoveryKey: string,
): Promise<void> {
  const recoveryKey = parseRecoveryKey(rawRecoveryKey);
  try {
    wipe(await unwrapAccountKeyWithRecoveryKey(recoveryKey, recovery));
  } catch {
    throw new RecoveryFailedError();
  } finally {
    wipe(recoveryKey);
  }
}

/** What a local recovery stores in place of the old key wraps. */
export type LocalRecovery = {
  material: AccountKeyMaterial;
  recovery: RecoveryKeySchema;
};

/**
 * Reset the master password of a `local` profile with the recovery key (ADR
 * 0001 D10), on the device only: unwrap the account key with the recovery
 * wrap kept at creation and wrap that same key under the new password (Argon2
 * in the worker) and `newRecoveryKey`, which the user saved already. Vault keys
 * and the keypair stay, so every record stays readable; the old recovery key stops working once the
 * result is stored.
 *
 * Throws `RecoveryKeyInvalidError` (malformed key), `RecoveryFailedError`
 * (the key doesn't open the wrap) or `LocalRecoveryMismatchError`.
 */
export async function recoverLocalVault(
  material: AccountKeyMaterial,
  recovery: RecoveryWrapSchema,
  vaults: readonly MemberVault[],
  rawRecoveryKey: string,
  newPassword: string,
  newRecoveryKey: Uint8Array,
): Promise<LocalRecovery> {
  return await rewrapOnDevice(recovery, vaults, rawRecoveryKey, async (accountKey) => {
    const passwordWrap = await wrapGivenAccountKeyForPassword(newPassword, accountKey);
    const newRecovery = await wrapRecovery(accountKey, newRecoveryKey);
    return {
      material: { ...passwordWrap, userKeyPair: material.userKeyPair },
      recovery: newRecovery,
    };
  });
}

/** What a linked profile's offline reset stores. */
export type LinkedRecovery = {
  material: AccountKeyMaterial;
  recoveryWrap: RecoveryWrapSchema;
  pending: SealedPendingRecovery;
  /** `pending` opened, for finishing it right away when online. */
  serverRecovery: PendingRecovery;
  /** For the server's wrap when it is finished right away. The caller wipes it. */
  accountKey: Uint8Array;
};

/**
 * The proof is the key the server still knows: an earlier pending reset's, when there is one; see
 * docs/architecture/auth.md (Recovery, linked profile). `secretKey` (`null`: none) is sealed with
 * it: the profile's key until the server takes the reset (ADR 0008 D7).
 *
 * Throws like `recoverLocalVault`.
 */
export async function recoverLinkedVault(
  material: AccountKeyMaterial,
  recoveryWrap: RecoveryWrapSchema,
  vaults: readonly MemberVault[],
  earlier: SealedPendingRecovery | null,
  rawRecoveryKey: string,
  newPassword: string,
  newRecoveryKey: Uint8Array,
  secretKey: SecretKey | null,
): Promise<LinkedRecovery> {
  return await rewrapOnDevice(
    recoveryWrap,
    vaults,
    rawRecoveryKey,
    async (accountKey, recoveryKey) => {
      const recoveryAuthKey = earlier
        ? parsePendingRecovery(openPendingRecovery(accountKey, earlier)).recoveryAuthKey
        : await recoveryAuthKeyOf(recoveryKey);
      const passwordWrap = await wrapGivenAccountKeyForPassword(newPassword, accountKey);
      const newRecovery = await wrapRecovery(accountKey, newRecoveryKey);
      const pending: PendingRecovery = {
        recoveryAuthKey,
        recoveryKeys: newRecovery,
        secretKey: secretKey ? toBase64(secretKey) : null,
      };
      const { recoveryVerifier: _, ...newWrap } = newRecovery;
      const plaintext = fromString(JSON.stringify(pending));
      try {
        return {
          material: { ...passwordWrap, userKeyPair: material.userKeyPair },
          recoveryWrap: newWrap,
          pending: sealPendingRecovery(accountKey, plaintext),
          serverRecovery: pending,
          accountKey: accountKey.slice(),
        };
      } finally {
        wipe(plaintext);
      }
    },
  );
}

/** The recovery wrap and verifier for a key the user holds; works on a copy, then wipes it. */
export async function wrapRecovery(accountKey: Uint8Array, newRecoveryKey: Uint8Array) {
  const { recoveryKey, ...recovery } = await generateRecoveryKeys(
    accountKey,
    newRecoveryKey.slice(),
  );
  wipe(recoveryKey);
  return recovery;
}

async function recoveryAuthKeyOf(recoveryKey: Uint8Array): Promise<string> {
  const recoveryAuthKey = await deriveRecoveryAuthKey(recoveryKey);
  try {
    return toBase64(recoveryAuthKey);
  } finally {
    wipe(recoveryAuthKey);
  }
}

/**
 * Unwrap the account key with the recovery key and hand it to `rewrap`.
 *
 * The recovered key must open the personal vault: the result replaces the
 * only password wrap on the device, and one around another key would lock
 * the vault for good.
 */
async function rewrapOnDevice<T>(
  wrap: RecoveryWrapSchema,
  vaults: readonly MemberVault[],
  rawRecoveryKey: string,
  rewrap: (accountKey: Uint8Array, recoveryKey: Uint8Array) => Promise<T>,
): Promise<T> {
  const recoveryKey = parseRecoveryKey(rawRecoveryKey);
  let accountKey: Uint8Array | undefined;
  try {
    try {
      accountKey = await unwrapAccountKeyWithRecoveryKey(recoveryKey, wrap);
    } catch {
      throw new RecoveryFailedError();
    }
    try {
      assertOpensPersonalVault(accountKey, vaults);
    } catch {
      throw new LocalRecoveryMismatchError();
    }
    return await rewrap(accountKey, recoveryKey);
  } finally {
    wipe(recoveryKey);
    if (accountKey) wipe(accountKey);
  }
}

/** A pending recovery opened from its seal (`openPendingRecovery`); wipes `plaintext`. */
export function parsePendingRecovery(plaintext: Uint8Array): PendingRecovery {
  try {
    return pendingRecoverySchema.parse(JSON.parse(new TextDecoder().decode(plaintext)));
  } finally {
    wipe(plaintext);
  }
}

/** The secret key a pending reset chose (`null`: none); the caller wipes it. */
export function pendingSecretKey(pending: PendingRecovery): SecretKey | null {
  return pending.secretKey === null ? null : fromBase64(pending.secretKey);
}

/**
 * Finish a linked profile's offline reset on the server (`recovery.startRecovery`
 * + `finishRecovery`): the old recovery key's proof, a new OPAQUE registration
 * for the new password (`opaquePassword`, its `deriveOpaquePassword`) and the
 * key set: the recovery wrap made on the device plus the server's wrap, which
 * `wrapForServer` makes with the registration's export key (ADR 0007 D3). The server swaps the OPAQUE record and key set
 * and revokes every session, as for `recoverAccount`.
 *
 * Throws `RecoveryFailedError` (the server refused: the account's recovery key
 * changed meanwhile, or the reset already went through), `LoginThrottledError`
 * or `LoginUnreachableError` (retry later).
 */
export async function finishPendingRecovery(
  trpc: RecoveryTRPCClient,
  rawEmail: string,
  opaquePassword: Uint8Array,
  pending: PendingRecovery,
  wrapForServer: (exportKey: Uint8Array) => Promise<ServerKeyWrap>,
): Promise<void> {
  const email = normalizeEmail(rawEmail);
  const {
    reply: { attemptId },
    registrationRecord,
    exportKey,
  } = await registerOpaque(
    opaqueInput(opaquePassword),
    email,
    async (registrationRequest) => {
      try {
        return await trpc.recovery.startRecovery.mutate({
          email,
          recoveryAuthKey: pending.recoveryAuthKey,
          registrationRequest,
        });
      } catch (err) {
        throw recoveryRequestFailure(err);
      }
    },
    () => new RecoveryFailedError(),
  );

  let serverKeyWrap: ServerKeyWrap;
  try {
    serverKeyWrap = await wrapForServer(exportKey);
  } finally {
    wipe(exportKey);
  }
  try {
    await trpc.recovery.finishRecovery.mutate({
      email,
      attemptId,
      registrationRecord,
      userKeys: { ...pending.recoveryKeys, ...serverKeyWrap },
    });
  } catch (err) {
    throw recoveryRequestFailure(err);
  }
}

function recoveryRequestFailure(err: unknown): Error {
  if (isThrottled(err)) return new LoginThrottledError();
  if (!isServerAnswer(err) || isServerError(err)) return new LoginUnreachableError();
  return new RecoveryFailedError();
}
