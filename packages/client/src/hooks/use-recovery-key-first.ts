import { genKey, normalizeEmail, wipe } from "@repo/crypto";
import { useCallback, useEffect, useRef, useState } from "react";

type Held = { owner: string; key: Uint8Array; saved: boolean; run: (key: Uint8Array) => void };

/**
 * Draws a new recovery key and has the user save it before anything commits it (ADR 0008 rule 2).
 * A retry for the same `owner` reuses the saved key: an unanswered attempt may have committed it.
 */
export function useRecoveryKeyFirst() {
  const [shown, setShown] = useState<Uint8Array | null>(null);
  const held = useRef<Held>(undefined);

  const discard = useCallback(() => {
    if (held.current) wipe(held.current.key);
    held.current = undefined;
  }, []);
  useEffect(() => discard, [discard]);

  /** Runs `commit` once the key is saved; true when the key has to be shown first. */
  function withSavedKey(owner: string, commit: (key: Uint8Array) => void): boolean {
    // As the server sees it: a second key for the same account would silently not work.
    const account = normalizeEmail(owner);
    if (held.current?.saved && held.current.owner === account) {
      commit(held.current.key);
      return false;
    }
    discard();
    const key = genKey();
    held.current = { owner: account, key, saved: false, run: commit };
    // The dialog wipes what it shows.
    setShown(key.slice());
    return true;
  }

  function onSaved() {
    setShown(null);
    const next = held.current;
    if (!next) return;
    next.saved = true;
    next.run(next.key);
  }

  return { shown, withSavedKey, onSaved, discard };
}
