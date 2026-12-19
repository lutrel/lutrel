import { createUserKeyPair } from "./user-key-pair";
import { createVault, generateRecoveryKeys } from "./user-keys";
import { genKey, wipe } from "./util/secrets-utils";

/** The default vault's metadata; the user can rename it later. */
const PERSONAL_VAULT_META = { name: "Personal" };

/**
 * A complete new keyring (ADR 0001 D3): a fresh account key wrapped by
 * `wrapAccountKey` (for the server or for this device, ADR 0007) and under a
 * recovery key (a fresh one, unless the user already holds it), the personal vault and
 * the sharing keypair, both wrapped under the account key.
 *
 * The caller owns (and wipes) `accountKey` and `recoveryKey`; the recovery key
 * is shown to the user once and never sent anywhere.
 */
export async function createKeyring<Wrap>(
  wrapAccountKey: (accountKey: Uint8Array) => Promise<Wrap>,
  heldRecoveryKey?: Uint8Array,
) {
  const accountKey = genKey();
  let recoveryKey: Uint8Array | undefined;
  try {
    const accountKeyWrap = await wrapAccountKey(accountKey);
    const { recoveryKey: newRecoveryKey, ...recovery } = await generateRecoveryKeys(
      accountKey,
      heldRecoveryKey,
    );
    recoveryKey = newRecoveryKey;
    return {
      accountKey,
      recoveryKey,
      accountKeyWrap,
      recovery,
      personalVault: createVault(accountKey, PERSONAL_VAULT_META),
      userKeyPair: createUserKeyPair(accountKey),
    };
  } catch (e) {
    wipe(accountKey);
    if (recoveryKey) wipe(recoveryKey);
    throw e;
  }
}
