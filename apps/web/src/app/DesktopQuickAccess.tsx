import { Suspense } from "react";
import { useQuickAccessOpen } from "@/lib/desktop-shell";
import { lazyPreload } from "@/lib/lazy-preload";

const QuickAccess = lazyPreload(() => import("@/features/quick-access"));

/** Mounted only while the desktop app's shortcut has the panel open; a browser never gets the event. */
export function DesktopQuickAccess() {
  const open = useQuickAccessOpen();
  return open ? (
    <Suspense fallback={null}>
      <QuickAccess />
    </Suspense>
  ) : null;
}
