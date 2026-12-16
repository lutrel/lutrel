import type { SessionContext } from "@repo/client";
import type { ContextType } from "react";
import type { UnlockedState } from "../shared/protocol";

type Session = ContextType<typeof SessionContext>;

/**
 * The session with a callback after every call that swaps or drops the server session. Attaching
 * while already `online` (a fresh login) changes no React state, so nothing would re-render.
 */
export function trackServerSession(session: Session, onChange: () => void): Session {
  return {
    ...session,
    attachServer: async (sessionId, sessionKey, salt) => {
      try {
        await session.attachServer(sessionId, sessionKey, salt);
      } finally {
        onChange();
      }
    },
    linkServer: async (sessionId, sessionKey, salt) => {
      try {
        await session.linkServer(sessionId, sessionKey, salt);
      } finally {
        onChange();
      }
    },
    detachServer: () => {
      session.detachServer();
      onChange();
    },
  };
}

export type UnlockedSnapshot = {
  unlocked: boolean;
  profileId: string | undefined;
  serverSessionId: string | undefined;
};

/**
 * Reports the state to keep when the unlocked profile or its server session changes, and `null`
 * once a vault that was open locks; the same snapshot again (a re-render) reports nothing.
 */
export function createUnlockedReporter(
  exportState: (profileId: string | undefined) => UnlockedState | null,
  report: (unlocked: UnlockedState | null) => void,
) {
  let last: string | null = null;
  return (snapshot: UnlockedSnapshot) => {
    if (!snapshot.unlocked) {
      if (last !== null) report(null);
      last = null;
      return;
    }
    const key = JSON.stringify([snapshot.profileId ?? null, snapshot.serverSessionId ?? null]);
    if (key === last) return;
    last = key;
    report(exportState(snapshot.profileId));
  };
}
