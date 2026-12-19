import { normalizeEmail, wipe } from "@repo/crypto";
import { useEffect, useRef, useState } from "react";
import { chosenSecretKey } from "../account/secret-key";
import { useStore } from "../providers/StoreProvider";

/**
 * Whether the linked profile of `email` on this device stores a secret key; false without such a
 * profile, undefined while its key is being read. The key itself is not handed out. A form that
 * stays mounted passes a new `revision` to have it read again.
 */
export function useStoredSecretKey(email: string, revision = 0): boolean | undefined {
  const store = useStore();
  const storeRef = useRef(store);
  storeRef.current = store;
  const profileId = store.profiles.find(
    (p) => p.mode === "linked" && p.email === normalizeEmail(email),
  )?.profileId;
  const [read, setRead] = useState<{ profileId: string; revision: number; stored: boolean }>();

  useEffect(() => {
    if (!profileId) return;
    let current = true;
    void chosenSecretKey(storeRef.current, profileId).then((key) => {
      if (key) wipe(key);
      if (current) setRead({ profileId, revision, stored: key !== null });
    });
    return () => {
      current = false;
    };
  }, [profileId, revision]);

  if (!profileId) return false;
  return read?.profileId === profileId && read.revision === revision ? read.stored : undefined;
}
