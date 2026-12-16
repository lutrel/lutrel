import { useSessionRestore } from "@repo/client";
import { type ReactNode, useEffect } from "react";

/** The desktop app reopens unlocked from its keychain (`installDesktopShell`); held blank meanwhile, so the
 * unlock screen never flashes. A browser has nothing to restore and renders at once. */
export function SessionRestore({ children }: { children: ReactNode }) {
  const { status, tryRestore } = useSessionRestore();

  useEffect(() => {
    void tryRestore();
  }, [tryRestore]);

  return status === "restoring" ? null : children;
}
