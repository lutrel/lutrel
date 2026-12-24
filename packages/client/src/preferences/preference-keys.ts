import { ACCENT_STORAGE_KEY, THEME_STORAGE_KEY } from "@repo/ui-shared";

/**
 * Every `PreferencesStore` key in one place. The values are the literals that
 * were already shipped — changing one silently resets that preference for
 * existing users.
 */
export const PREF_KEYS = {
  theme: THEME_STORAGE_KEY,
  accent: ACCENT_STORAGE_KEY,
  sort: "lutrel-sort",
  /** Web "All vaults" list: grouped by vault ("By vault" in the sort menu). */
  groupByVault: "lutrel-group-by-vault",
  /** "all" or a vault id; a vault this profile doesn't have reads as "all". */
  vaultFilter: "lutrel-vault-filter",
  /** Per profile: see `biometricDismissedKey`. */
  biometricDismissed: "biometric-dismissed",
  /** Per profile: see `backupReminderSnoozedKey`. */
  backupReminderSnoozed: "backup-reminder-snoozed",
  /** Per profile: see `staleDeviceCredentialKey`. */
  staleDeviceCredential: "stale-device-credential",
  /** Per account email: see `signUpKitKey`. */
  signUpKit: "sign-up-kit",
  recentRecords: "search.recent-records",
  /** Web categories sidebar, from `lg` up (narrower it is always collapsed). */
  sidebarCollapsed: "lutrel-sidebar-collapsed",
  /** Opt-in favicon lookups (`WebsiteIconsContext`); off sends no host to DuckDuckGo or our server. */
  websiteIcons: "lutrel-website-icons",
  /** Opt-in error reports to our own server (ADR 0003). */
  errorReports: "lutrel-error-reports",
  unsentErrorReports: "lutrel-unsent-error-reports",

  generatorMode: "lutrel-generator-mode",
  generatorPasswordOptions: "lutrel-generator-password-options",
  generatorPassphraseOptions: "lutrel-generator-passphrase-options",

  clipboardClearSeconds: "lutrel-clipboard-clear",
  autoLockMinutes: "lutrel-auto-lock",
  revealTimeoutSeconds: "lutrel-reveal-timeout",
} as const;

export type PreferenceKey = (typeof PREF_KEYS)[keyof typeof PREF_KEYS];

/** The user declined biometric unlock for this profile (ADR 0001 D2: per profile). */
export function biometricDismissedKey(profileId: string): string {
  return `${PREF_KEYS.biometricDismissed}:${profileId}`;
}

/** The server-side device credential of a biometric unlock the OS dropped, until a password unlock removes it. */
export function staleDeviceCredentialKey(profileId: string): string {
  return `${PREF_KEYS.staleDeviceCredential}:${profileId}`;
}

/** The kit of a sign-up for this (normalized) email that nothing confirmed yet (`account/sign-up-kit.ts`). */
export function signUpKitKey(account: string): string {
  return `${PREF_KEYS.signUpKit}:${account}`;
}

/** When the user last put off the backup reminder for this profile (ADR 0001 D12). */
export function backupReminderSnoozedKey(profileId: string): string {
  return `${PREF_KEYS.backupReminderSnoozed}:${profileId}`;
}
