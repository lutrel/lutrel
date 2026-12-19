import type { SecretKey } from "@repo/crypto";
import { fromBase64, toBase64 } from "@repo/util";
import * as SecureStore from "expo-secure-store";
import type { SecretKeyStorage } from "./profiles";

const itemKey = (profileId: string) => `lutrel.secret-key.${profileId}`;

/**
 * The profiles' secret keys in Keychain/Keystore (ADR 0008 D4). No biometric gate: a key is only
 * read once the password was typed. This device only, so a restored phone asks for it again.
 */
export const nativeSecretKeys: SecretKeyStorage = {
  async load(profileId): Promise<SecretKey | null> {
    const encoded = await SecureStore.getItemAsync(itemKey(profileId));
    return encoded === null ? null : fromBase64(encoded);
  },
  async save(profileId, secretKey) {
    await SecureStore.setItemAsync(itemKey(profileId), toBase64(secretKey), {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    });
  },
  async clear(profileId) {
    await SecureStore.deleteItemAsync(itemKey(profileId));
  },
};
