import { isWebStoragePersistent } from "@repo/store/drivers/web";
import { useEffect, useState } from "react";
import { isDesktopShell } from "@/lib/desktop-shell";

/**
 * Whether vaults outlive this page: false in a Firefox private window, where
 * the browser refuses OPFS and the databases live in memory (lost on
 * lock, which reloads, and on close). Always true in the desktop app, whose
 * databases are files of the app. `null` until known.
 */
export function useStoragePersistent(): boolean | null {
  const [persistent, setPersistent] = useState<boolean | null>(isDesktopShell() ? true : null);
  useEffect(() => {
    if (isDesktopShell()) return;
    let current = true;
    void isWebStoragePersistent().then((value) => {
      if (current) setPersistent(value);
    });
    return () => {
      current = false;
    };
  }, []);
  return persistent;
}
