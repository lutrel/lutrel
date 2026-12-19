import { type OpenDatabase, ProfileStore } from "@repo/store";
import { createWebDriver } from "@repo/store/drivers/web";
import { useRef } from "react";
import { desktopSecretKeys, isDesktopShell, openDesktopDatabase } from "@/lib/desktop-shell";

/** The desktop app's SQLite files, else OPFS through sqlocal. */
function profileDatabases(): OpenDatabase {
  return isDesktopShell() ? openDesktopDatabase : createWebDriver;
}

/** The profiles on this device: one database each, plus the registry. */
export function useProfileStore() {
  const profilesRef = useRef<ProfileStore | null>(null);
  profilesRef.current ??= new ProfileStore(profileDatabases(), {
    secretKeys: isDesktopShell() ? desktopSecretKeys : undefined,
  });

  return profilesRef.current;
}
