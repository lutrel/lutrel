import { SessionContext, ShortcutLayer } from "@repo/client";
import { useCallback, useContext, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { QuickUnlock } from "@/features/auth";
import { closeQuickAccess, QUICK_ACCESS_BLUR_EVENT } from "@/lib/desktop-shell";
import { QuickSearch } from "./QuickSearch";

/** The page behind stays out of reach (Tab, screen readers) while the panel covers it. */
function useInertRoot() {
  useEffect(() => {
    const root = document.getElementById("root");
    if (!root) return;
    root.inert = true;
    return () => {
      root.inert = false;
    };
  }, []);
}

/**
 * The desktop app's quick access panel (apps/desktop/CLAUDE.md, Quick access), over the whole window:
 * the unlock while locked, then the login search. The shell opens it; Esc, an action or focus loss close it.
 */
export default function QuickAccess() {
  const { vaultUnlocked } = useContext(SessionContext);
  const busy = useRef(false);
  const close = useCallback(() => void closeQuickAccess(), []);
  useInertRoot();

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

  return createPortal(
    // The vault's own shortcuts (lock, search, copy) stay muted beneath the panel.
    <ShortcutLayer>
      <dialog
        open
        aria-modal
        aria-label="Quick access"
        className="fixed inset-0 z-60 m-0 flex size-full max-h-none max-w-none flex-col items-center justify-center border-0 bg-background p-4 text-foreground"
      >
        {vaultUnlocked ? (
          <QuickSearch onDone={close} />
        ) : (
          <QuickUnlock
            onBusyChange={(next) => {
              busy.current = next;
            }}
          />
        )}
      </dialog>
    </ShortcutLayer>,
    document.body,
  );
}
