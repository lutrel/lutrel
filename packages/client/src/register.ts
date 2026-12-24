import {
  normalizeEmail,
  type SecretKey,
  unwrapAccountKeyWithRecoveryKey,
  wipe,
  wrapAccountKeyForServer,
} from "@repo/crypto";
import type { FinishRegistrationInput, RecoveryKeySchema } from "@repo/schema";
import type { AppRouter } from "@repo/types";
import { logError } from "@repo/util";
import type { TRPCClient } from "@trpc/client";
import { endUnusedSession } from "./account/end-unused-session";
import type { SessionParams } from "./account/held-session";
import { generateAccountKeyring } from "./account/new-keyring";
import {
  type LoginTRPCClient,
  loginUser,
  OpaqueLoginFailedError,
  SecondFactorCancelledError,
} from "./login";
import { opaqueInputFor, registerOpaque } from "./opaque";
import { isServerAnswer, isServerError, isThrottled } from "./util/trpc-errors";

type RegisterProcedures = TRPCClient<AppRouter>["register"];

/** The finish's answer is never read, so a client that answers it with anything will do. */
export type RegistrationTRPCClient = {
  register: {
    startRegistration: RegisterProcedures["startRegistration"];
    finishRegistration: {
      mutate: (
        input: Parameters<RegisterProcedures["finishRegistration"]["mutate"]>[0],
      ) => Promise<unknown>;
    };
  };
};

export class RegistrationStartFailedError extends Error {
  override message = "RegistrationStartFailedError";
}

export class RegistrationFinishFailedError extends Error {
  override message = "RegistrationFinishFailedError";
}

/** No answer about the finish: the account may or may not have been created. */
export class RegistrationUnconfirmedError extends RegistrationFinishFailedError {
  override message = "RegistrationUnconfirmedError";
}

/** What `finishRegistration` stores: the key set, the personal vault, the keypair, other vaults. */
export type RegistrationKeyring = Pick<
  FinishRegistrationInput,
  "userKeys" | "personalVault" | "userKeyPair" | "vaults"
>;

/**
 * Drive a full OPAQUE registration handshake + key derivation: a new account
 * key, wrapped for the server with the registration's export key and under
 * `newRecoveryKey`, plus the personal vault key and the sharing private key, both
 * wrapped under the account key. The device's own wrap comes with the first login.
 *
 * Throws RegistrationStartFailedError, RegistrationFinishFailedError (refused) or
 * RegistrationUnconfirmedError.
 *
 * @param newRecoveryKey saved by the user before this call (ADR 0008 rule 2); never sent to the
 *   server, and left to the caller to wipe
 * @param invite one-time invite code; required when the server has registration disabled
 * @param onRecoveryWrap gets the new account's recovery wrap before the first request
 */
export async function registerNewUser(
  trpc: RegistrationTRPCClient,
  rawEmail: string,
  password: string,
  newRecoveryKey: Uint8Array,
  invite?: string,
  secretKey?: SecretKey,
  onRecoveryWrap?: (recovery: RecoveryKeySchema) => void,
): Promise<void> {
  const recoveryKey = newRecoveryKey.slice();
  try {
    // Only its wraps leave this function.
    const created = await generateAccountKeyring(recoveryKey);
    const { accountKey, recovery, personalVault, userKeyPair } = created;
    try {
      onRecoveryWrap?.(recovery);
      await registerAccount(
        trpc,
        rawEmail,
        password,
        async (exportKey) => ({
          userKeys: { ...recovery, ...(await wrapAccountKeyForServer(exportKey, accountKey)) },
          personalVault,
          userKeyPair,
        }),
        invite,
        secretKey,
      );
    } finally {
      wipe(accountKey);
    }
  } finally {
    wipe(recoveryKey);
  }
}

// `refused` includes an account with two-factor on, which a new account never has.
export type RegistrationCheck = "confirmed" | "refused" | "other_key" | "unchecked";

/**
 * Whether the account behind `email` holds the keys just registered: the server answers a taken
 * email like a new one, so only a sign-in can tell. The session it makes is ended again.
 */
export async function checkRegistration(
  trpc: LoginTRPCClient,
  email: string,
  password: string,
  recoveryKey: Uint8Array,
  secretKey?: SecretKey,
): Promise<RegistrationCheck> {
  let session: SessionParams | undefined;
  try {
    const { accountKey, recoveryKeys } = await loginUser(
      trpc,
      async (...params) => {
        session = params;
      },
      email,
      password,
      undefined,
      secretKey,
    );
    if (accountKey) wipe(accountKey);
    try {
      wipe(await unwrapAccountKeyWithRecoveryKey(recoveryKey, recoveryKeys));
    } catch {
      return "other_key";
    }
    return "confirmed";
  } catch (err) {
    // A new account never asks for a second factor.
    if (err instanceof OpaqueLoginFailedError || err instanceof SecondFactorCancelledError)
      return "refused";
    logError("Checking the new account failed", err);
    return "unchecked";
  } finally {
    if (session) await endUnusedSession(trpc, session);
  }
}

/**
 * The OPAQUE registration for `email` + `password`, storing the keyring
 * `getKeyring` resolves on the server as the account's keys: a new one
 * (`registerNewUser`) or a local vault's (linking, ADR 0001 D9). It's asked
 * for only once the server answered the registration request, with the export key to make the
 * server's wrap with (ADR 0007 D2; wiped here). Like the server, it doesn't tell whether the
 * email was taken: an account that exists already is left as it is.
 *
 * Throws RegistrationStartFailedError or RegistrationFinishFailedError.
 */
export async function registerAccount(
  trpc: RegistrationTRPCClient,
  rawEmail: string,
  password: string,
  getKeyring: (exportKey: Uint8Array) => RegistrationKeyring | Promise<RegistrationKeyring>,
  invite?: string,
  secretKey?: SecretKey,
): Promise<void> {
  const email = normalizeEmail(rawEmail);
  const { registrationRecord, exportKey } = await registerOpaque(
    await opaqueInputFor(password, email, secretKey),
    email,
    async (registrationRequest) => {
      try {
        return await trpc.register.startRegistration.mutate({ email, registrationRequest, invite });
      } catch {
        throw new RegistrationStartFailedError();
      }
    },
    (phase) =>
      phase === "start" ? new RegistrationStartFailedError() : new RegistrationFinishFailedError(),
  );
  let keyring: RegistrationKeyring;
  try {
    keyring = await getKeyring(exportKey);
  } finally {
    wipe(exportKey);
  }

  try {
    await trpc.register.finishRegistration.mutate({
      email,
      registrationRecord,
      ...keyring,
      invite,
    });
  } catch (err) {
    const refused = isThrottled(err) || (isServerAnswer(err) && !isServerError(err));
    throw refused ? new RegistrationFinishFailedError() : new RegistrationUnconfirmedError();
  }
}
