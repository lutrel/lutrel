import { TRPCClientError } from "@trpc/client";

export function trpcError(code: string, httpStatus: number, message: string) {
  return new TRPCClientError(message, {
    result: { error: { message, code: -32001, data: { code, httpStatus } } },
  } as never);
}

const zeros = (bytes: number) => btoa("\0".repeat(bytes));

/** As a device login gets it: without the server's wrap of the account key. */
export const SUCCESS = {
  sessionId: "s-1",
  userId: "user-1",
  recoveryKeys: {
    recoveryKekSalt: zeros(32),
    encryptedAccountKeyRecovery: zeros(48),
    accountKeyEncryptionNonceRecovery: zeros(24),
  },
  vaultKeys: [],
  userKeyPair: {
    keyVersion: 1,
    publicKey: zeros(1248),
    encryptedPrivateKey: zeros(80),
    privateKeyEncryptionNonce: zeros(24),
  },
};
