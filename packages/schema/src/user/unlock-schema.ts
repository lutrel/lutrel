import type { MemberVault } from "../vault-schema";
import type { RecoveryWrapSchema, UserKeyPair } from "./key-schema";

export type VaultUnlockInfo = {
  email: string;
  userId: string;
  password: string;
  /** Opened from the server's wrap; null when that didn't open. Whoever takes the info wipes it. */
  accountKey: Uint8Array | null;
  recoveryKeys: RecoveryWrapSchema;
  vaultKeys: MemberVault[];
  userKeyPair: UserKeyPair;
};
