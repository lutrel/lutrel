import { SessionContext, useRecordsContext } from "@repo/client";
import { useCallback, useContext, useEffect, useRef } from "react";
import { QuickUnlock } from "@/features/auth";
import { closeQuickAccess, QUICK_ACCESS_BLUR_EVENT, quickAccessReady } from "@/lib/desktop-shell";
import { QuickSearch } from "./QuickSearch";

/**
 * The desktop app's quick access panel (apps/desktop/CLAUDE.md, Quick access), the whole page of its own
 * transparent window: the unlock while locked, then the login search. Esc, an action or focus loss close it.
 */
export default function QuickAccess() {
  const { vaultUnlocked } = useContext(SessionContext);
  const { ready: recordsReady } = useRecordsContext();
  const busy = useRef(false);
  const close = useCallback(() => void closeQuickAccess(), []);
  // Hidden until then: the unlock, or the search with its logins, never an empty list that fills in.
  const rendered = !vaultUnlocked || recordsReady;
  useEffect(() => {
    if (rendered) void quickAccessReady();
  }, [rendered]);

  useEffect(() => {
    const onBlur = () => {
      if (!busy.current) close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      close();
    };
    window.addEventListener(QUICK_ACCESS_BLUR_EVENT, onBlur);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener(QUICK_ACCESS_BLUR_EVENT, onBlur);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [close]);

  return (
    <main
      aria-label="Quick access"
      className="flex h-dvh w-full flex-col overflow-hidden rounded-2xl border border-foreground/10 bg-background/40 p-3 text-foreground"
    >
      {vaultUnlocked ? (
        <QuickSearch onDone={close} />
      ) : (
        <div className="flex flex-1 items-center justify-center">
          <QuickUnlock
            onBusyChange={(next) => {
              busy.current = next;
            }}
          />
        </div>
      )}
    </main>
  );
}
