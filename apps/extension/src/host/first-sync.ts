import type { SessionMode, SyncStatus } from "@repo/client";

export type FirstSyncInput = {
  mode: SessionMode | undefined;
  status: Pick<SyncStatus, "phase" | "paused" | "enabled" | "lastSyncedAt">;
  /** The vault's persisted pull cursors: empty until a sync went through (not lost on a restart). */
  cursors: Record<string, number>;
};

/**
 * Whether the open profile never synced and one is on its way. Only an online session can sync;
 * an error, a pause or a round that didn't get through end nothing by themselves.
 */
export function isFirstSyncPending({ mode, status, cursors }: FirstSyncInput): boolean {
  if (mode !== "online" || status.paused || status.phase === "error") return false;
  // A multi-page first pull stores cursors per page, so a running round with no finished one counts.
  if (status.phase === "syncing" && status.lastSyncedAt === null) return true;
  if (Object.keys(cursors).length > 0) return false;
  return !(status.phase === "offline" && status.enabled);
}
