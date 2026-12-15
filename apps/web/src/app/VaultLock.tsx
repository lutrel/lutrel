import {
  AUTO_LOCK_PREFERENCE,
  SessionContext,
  useChoicePreference,
  useShortcut,
} from "@repo/client";
import { useCallback, useContext } from "react";
import { useIdleLock } from "@/hooks/use-idle-lock";
import { useLockVault } from "@/hooks/use-lock-vault";
import { useDesktopLock, useDesktopQuit, useDesktopSessionStored } from "@/lib/desktop-shell";
import { SHORTCUTS } from "@/lib/shortcuts";

function UnlockedVaultLock() {
  const lockVault = useLockVault();
  const [autoLockMinutes] = useChoicePreference(AUTO_LOCK_PREFERENCE);

  useIdleLock(autoLockMinutes, lockVault);
  useDesktopLock(lockVault);
  useShortcut(SHORTCUTS.lockVault.key, lockVault, {
    description: SHORTCUTS.lockVault.description,
    allowInInput: true,
  });

  return null;
}

/** The desktop quick access panel unlocked (or reconnected) the vault: a locked or offline window reloads, and its
 * session restore opens it from the keychain, so the auto-lock runs here (apps/desktop/CLAUDE.md, Quick access). */
function useRestoreAfterQuickAccess() {
  const { vaultUnlocked, mode } = useContext(SessionContext);
  const restore = useCallback(() => {
    if (!vaultUnlocked || mode === "offline") window.location.reload();
  }, [vaultUnlocked, mode]);
  useDesktopSessionStored(restore);
}

/** Idle lock, the lock shortcut and the desktop app's lock on close, on every route while the
 * vault is unlocked; the desktop quit's clipboard clear also while it is locked. */
export function VaultLock() {
  useDesktopQuit();
  useRestoreAfterQuickAccess();
  const { vaultUnlocked } = useContext(SessionContext);
  return vaultUnlocked ? <UnlockedVaultLock /> : null;
}
