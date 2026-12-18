import { TRPCClientError } from "@trpc/client";

export function trpcError(code: string, httpStatus: number, message: string) {
  return new TRPCClientError(message, {
    result: { error: { message, code: -32001, data: { code, httpStatus } } },
  } as never);
}

const zeros = (bytes: number) => btoa("\0".repeat(bytes));

export const SUCCESS = {
  sessionId: "s-1",
  userId: "user-1",
  userPasswordKeys: {
    passwordKekParams: { t: 1, m: 8, p: 1 },
    passwordKekSalt: zeros(32),
    encryptedAccountKey: zeros(48),
    accountKeyEncryptionNonce: zeros(24),
  },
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
