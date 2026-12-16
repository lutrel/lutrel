import { useEffect, useState } from "react";
import { verifyWebApp, type WebCheck } from "../shared/web-verify";
import { relyingParty } from "./relying-party";

/**
 * Checks the configured web app against its release now; null in a build without one, or with
 * `onlyIfGranted` while the host permissions aren't granted (a fetch without them is blocked, and
 * only a user action may ask).
 */
export async function checkWebApp(onlyIfGranted = false): Promise<WebCheck | null> {
  const party = relyingParty();
  if (!party) return null;
  if (onlyIfGranted && !(await chrome.permissions.contains({ origins: party.origins })))
    return null;
  return await verifyWebApp(party.origin);
}

/** Whether the web app served right now differs from its release (see docs/security/web-served-code-trust.md). */
export function useWebAppMismatch(): boolean {
  const [mismatch, setMismatch] = useState(false);
  useEffect(() => {
    void checkWebApp(true).then((check) => setMismatch(check?.status === "mismatch"));
  }, []);
  return mismatch;
}
