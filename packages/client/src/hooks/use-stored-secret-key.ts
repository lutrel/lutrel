import { normalizeEmail, wipe } from "@repo/crypto";
import { useEffect, useRef, useState } from "react";
import { chosenSecretKey } from "../account/secret-key";
import { useStore } from "../providers/StoreProvider";

/**
 * Whether the linked profile of `email` on this device stores a secret key; false without such a
 * profile, undefined while its key is being read. The key itself is not handed out.
 */
export function useStoredSecretKey(email: string): boolean | undefined {
  const store = useStore();
  const storeRef = useRef(store);
  storeRef.current = store;
  const profileId = store.profiles.find(
    (p) => p.mode === "linked" && p.email === normalizeEmail(email),
  )?.profileId;
  const [read, setRead] = useState<{ profileId: string; stored: boolean }>();

  useEffect(() => {
    if (!profileId) return;
    let current = true;
    void chosenSecretKey(storeRef.current, profileId).then((key) => {
      if (key) wipe(key);
      if (current) setRead({ profileId, stored: key !== null });
    });
    return () => {
      current = false;
    };
  }, [profileId]);

  if (!profileId) return false;
  return read?.profileId === profileId ? read.stored : undefined;
}
