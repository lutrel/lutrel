import { vi } from "vitest";

/**
 * The real `@repo/client` exports `RecoveryKeyDialog` needs, for suites that
 * mock the package wholesale. Spread into the mock factory:
 * `...(await emergencyKitMocks())`. The server address comes from
 * `renderWithProviders`.
 */
export async function emergencyKitMocks() {
  const [
    {
      recoveryKeyChunks,
      RECOVERY_KEY_GROUPS,
      RECOVERY_KEY_GROUP_LENGTH,
      RECOVERY_KEY_PURPOSE,
      SECRET_KEY_PURPOSE,
    },
    { useEmergencyKit },
    { useCopyToClipboard },
  ] = await Promise.all([
    vi.importActual<typeof import("@repo/client/src/account/emergency-kit")>(
      "@repo/client/src/account/emergency-kit",
    ),
    vi.importActual<typeof import("@repo/client/src/hooks/use-emergency-kit")>(
      "@repo/client/src/hooks/use-emergency-kit",
    ),
    vi.importActual<typeof import("@repo/client/src/hooks/use-clipboard-clear")>(
      "@repo/client/src/hooks/use-clipboard-clear",
    ),
  ]);
  return {
    recoveryKeyChunks,
    RECOVERY_KEY_GROUPS,
    RECOVERY_KEY_GROUP_LENGTH,
    RECOVERY_KEY_PURPOSE,
    SECRET_KEY_PURPOSE,
    useEmergencyKit,
    useCopyToClipboard,
  };
}
