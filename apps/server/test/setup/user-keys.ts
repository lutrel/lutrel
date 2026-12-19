import { createKeyring, generateRecoveryKeys, genKey, wrapAccountKeyForServer } from "@repo/crypto";

/** A key set wrapping `accountKey` (a fresh one by default), as the client builds it. */
export async function buildUserKeys(exportKey: Uint8Array, accountKey: Uint8Array = genKey()) {
  const serverKeyWrap = await wrapAccountKeyForServer(exportKey, accountKey);
  return { ...(await generateRecoveryKeys(accountKey)), ...serverKeyWrap };
}

/** Everything the client sends at registration, as its `generateAccountKeyring`. */
export async function buildRegistrationKeys(exportKey: Uint8Array) {
  const { accountKeyWrap, recovery, ...keyring } = await createKeyring((accountKey) =>
    wrapAccountKeyForServer(exportKey, accountKey),
  );
  return { ...keyring, userKeys: { ...recovery, ...accountKeyWrap } };
}
