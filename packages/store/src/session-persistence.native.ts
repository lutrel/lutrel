import * as SecureStore from "expo-secure-store";
import type { LoginBundle } from "./session-persistence.types";

export type { LoginBundle };

// Inlined by Metro (EXPO_PUBLIC_*). A guard: the only typecheck covering this file (tsconfig.native.json) loads
// Node types for the driver test (node:sqlite), but the app build has none, so this file must not use them.
declare const process: { env: Record<string, string | undefined> };

/** One Keychain/Keystore item per profile (ADR 0001 D2). */
const loginBundleKey = (profileId: string) => `lutrel.login-bundle.${profileId}`;
// Reading the bundle prompts for biometrics; this unguarded marker says one exists without asking.
const loginBundleMarkerKey = (profileId: string) => `lutrel.login-bundle-set.${profileId}`;

// Dev-only escape hatch: skip the biometric prompt so fast-refresh reloads
// restore instantly. Never enabled in a production build.
const SKIP_BIOMETRIC =
  typeof __DEV__ !== "undefined" && __DEV__ && process.env.EXPO_PUBLIC_PERSIST_NO_BIOMETRIC === "1";

function writeOptions(): SecureStore.SecureStoreOptions {
  return {
    // Item is readable only while the device has been unlocked at least once,
    // never migrates to a new device via backup.
    keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    // Gate retrieval behind device biometric / passcode (Keychain access
    // control / Android Keystore user-authentication).
    requireAuthentication: !SKIP_BIOMETRIC,
    authenticationPrompt: "Unlock your vault",
  };
}

/**
 * On-device persistent login is available whenever secure storage is present.
 * The OS prompt itself enforces biometric/passcode at read time.
 */
export function isPersistentLoginAvailable(): boolean {
  return true;
}

export async function persistLoginBundle(profileId: string, bundle: LoginBundle): Promise<void> {
  await SecureStore.setItemAsync(loginBundleKey(profileId), JSON.stringify(bundle), writeOptions());
  await SecureStore.setItemAsync(loginBundleMarkerKey(profileId), "1", {
    keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
  });
}

export async function hasLoginBundle(profileId: string): Promise<boolean> {
  try {
    return (await SecureStore.getItemAsync(loginBundleMarkerKey(profileId))) !== null;
  } catch {
    return false;
  }
}

/**
 * Reading triggers the OS biometric/passcode prompt. Returns the profile's bundle,
 * or null if nothing is stored or the user cancelled / auth failed.
 */
export async function loadLoginBundle(profileId: string): Promise<LoginBundle | null> {
  try {
    const raw = await SecureStore.getItemAsync(loginBundleKey(profileId), writeOptions());
    const bundle = raw ? (JSON.parse(raw) as Partial<LoginBundle>) : null;
    // Gone (the OS drops it when the enrolled biometrics change) or from an older app version:
    // start over with a normal unlock.
    if (typeof bundle?.accountKeyB64 !== "string") {
      await SecureStore.deleteItemAsync(loginBundleMarkerKey(profileId));
      return null;
    }
    return bundle as LoginBundle;
  } catch {
    // User cancelled the prompt or authentication failed — treat as no session.
    return null;
  }
}

export async function clearLoginBundle(profileId: string): Promise<void> {
  await SecureStore.deleteItemAsync(loginBundleKey(profileId));
  await SecureStore.deleteItemAsync(loginBundleMarkerKey(profileId));
}
