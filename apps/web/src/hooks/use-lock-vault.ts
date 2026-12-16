import {
  END_SERVER_SESSION_TIMEOUT_MS,
  endServerSession,
  flushClipboardClear,
  useStore,
  useTRPCClient,
} from "@repo/client";
import { clearLoginBundle, secretsStore } from "@repo/store";
import { logError } from "@repo/util";
import { useCallback } from "react";

/** Module-wide: the idle lock, the shortcut and the buttons each hold their own hook instance. */
let locking = false;

/** Bounded like the logout: an unanswered keychain prompt must not keep the vault open. */
async function clearSavedSession(profileId: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      clearLoginBundle(profileId),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, END_SERVER_SESSION_TIMEOUT_MS);
      }),
    ]);
  } catch (e) {
    logError("Clearing the saved session failed", e);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lock the vault (web). `secretsStore` is memory-only on web, so a reload drops
 * every key; it also discards unsaved sheet state, which is the right trade for
 * a lock. Unlike mobile, the server session is ended first: nothing on this
 * device can sign with it after the reload, so it would only linger in Redis
 * until its TTL. Best-effort and bounded (`endServerSession`), so a slow or dead
 * network never keeps the vault open. A copied secret waiting for its auto-clear
 * is cleared before the reload, which would cancel the timer. The desktop app's keychain session
 * goes too, or the reload would restore it: the keys are wiped first, so no `persistSession` (a 401
 * during the logout detaches the server and saves again) can write it back, and it is cleared last,
 * bounded like the logout; the write order in `session-persistence` is untouched.
 */
export function useLockVault() {
  const trpc = useTRPCClient();
  const store = useStore();

  return useCallback(async () => {
    if (locking) return;
    locking = true;
    // The keys live until the reload: hide the page and make it inert right away,
    // so nothing can be read or clicked while the logout is in flight.
    document.body.style.visibility = "hidden";
    document.body.inert = true;
    const profileId = store.current()?.entry.profileId;
    secretsStore.lockVault();
    try {
      await Promise.all([
        flushClipboardClear(),
        secretsStore.hasServerSession ? endServerSession(trpc) : undefined,
      ]);
      if (profileId) await clearSavedSession(profileId);
    } finally {
      window.location.reload();
    }
  }, [trpc, store]);
}
