import { secretsStore } from "@repo/store";
import type { AppRouter } from "@repo/types";
import { logError } from "@repo/util";
import type { TRPCClient } from "@trpc/client";
import { endServerSession } from "../util/end-server-session";
import { HeldSession, type SessionParams } from "./held-session";

/**
 * Ends the session of a login that only served a check (best-effort). Its keys sit in memory only
 * for the logout request, and are never attached where a session already is.
 */
export async function endUnusedSession(
  trpc: Pick<TRPCClient<AppRouter>, "login">,
  params: SessionParams,
): Promise<void> {
  const session = HeldSession.of(params);
  try {
    if (secretsStore.hasServerSession) return;
    try {
      await session.attach((...p) => secretsStore.unlockSession(...p));
      await endServerSession(trpc);
    } catch (e) {
      logError("Ending an unused session failed", e);
    } finally {
      secretsStore.detachServer();
    }
  } finally {
    session.release();
  }
}
