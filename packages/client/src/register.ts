import { normalizeEmail, wipe } from "@repo/crypto";
import type { FinishRegistrationInput } from "@repo/schema";
import type { AppRouter } from "@repo/types";
import type { TRPCClient } from "@trpc/client";
import { generateAccountKeyring } from "./account/new-keyring";
import { opaqueInputFor, registerOpaque } from "./opaque";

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

/** What `finishRegistration` stores: the key set, the personal vault, the keypair, other vaults. */
export type RegistrationKeyring = Pick<
  FinishRegistrationInput,
  "userKeys" | "personalVault" | "userKeyPair" | "vaults"
>;

/**
 * Drive a full OPAQUE registration handshake + key derivation: a new account
 * key, wrapped for the server with the registration's export key and under a fresh
 * recovery key, plus the personal vault key and the sharing private key, both
 * wrapped under the account key. The device's own wrap comes with the first login.
 *
 * Throws RegistrationStartFailedError or RegistrationFinishFailedError on tRPC failure;
 * on the finish-failure path the recoveryKey buffer has already been wiped.
 *
 * @param invite one-time invite code; required when the server has registration disabled
 * @returns the recoveryKey (must be shown to the user exactly once and never sent to the server)
 */
export async function registerNewUser(
  trpc: RegistrationTRPCClient,
  rawEmail: string,
  password: string,
  invite?: string,
): Promise<Uint8Array> {
  let recoveryKey: Uint8Array | undefined;
  try {
    await registerAccount(
      trpc,
      rawEmail,
      password,
      async (exportKey) => {
        // Only its wraps leave this function.
        const created = await generateAccountKeyring(exportKey);
        wipe(created.accountKey);
        recoveryKey = created.recoveryKey;
        const { accountKeyWrap, recovery, personalVault, userKeyPair } = created;
        return { userKeys: { ...recovery, ...accountKeyWrap }, personalVault, userKeyPair };
      },
      invite,
    );
  } catch (e) {
    if (recoveryKey) wipe(recoveryKey);
    throw e;
  }
  if (!recoveryKey) throw new RegistrationFinishFailedError();
  return recoveryKey;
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
): Promise<void> {
  const email = normalizeEmail(rawEmail);
  const { registrationRecord, exportKey } = await registerOpaque(
    await opaqueInputFor(password, email),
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
  } catch {
    throw new RegistrationFinishFailedError();
  }
}
