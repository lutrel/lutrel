import { describe, expect, it, vi } from "vitest";
import { createKeyring } from "../src/keyring";
import { unwrapUserPrivateKey } from "../src/user-key-pair";
import {
  unwrapAccountKeyWithRecoveryKey,
  unwrapServerAccountKey,
  unwrapVaultKey,
  wrapAccountKeyForServer,
} from "../src/user-keys";
import { genKey } from "../src/util/secrets-utils";
import { decryptVaultMeta } from "../src/vault-data";

describe("createKeyring", () => {
  it("wraps one account key with the given wrap and the recovery key, plus vault and keypair", async () => {
    const exportKey = genKey();
    const { accountKey, recoveryKey, accountKeyWrap, recovery, personalVault, userKeyPair } =
      await createKeyring((key) => wrapAccountKeyForServer(exportKey, key));

    expect(await unwrapServerAccountKey(exportKey, accountKeyWrap)).toEqual(accountKey);
    expect(await unwrapAccountKeyWithRecoveryKey(recoveryKey, recovery)).toEqual(accountKey);
    const vaultKey = unwrapVaultKey(accountKey, personalVault);
    expect(decryptVaultMeta(vaultKey, personalVault.vaultId, personalVault)).toEqual({
      name: "Personal",
    });
    expect(() => unwrapUserPrivateKey(accountKey, userKeyPair)).not.toThrow();
  });

  it("wipes the account key when the wrap fails", async () => {
    const wrap = vi.fn<(key: Uint8Array) => Promise<void>>().mockRejectedValue(new Error("no"));
    await expect(createKeyring(wrap)).rejects.toThrow("no");
    expect(wrap.mock.calls[0]?.[0]).toEqual(new Uint8Array(32));
  });
});
