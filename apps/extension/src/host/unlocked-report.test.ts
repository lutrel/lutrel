import type { SessionContext } from "@repo/client";
import type { ContextType } from "react";
import { describe, expect, it, vi } from "vitest";
import type { UnlockedState } from "../shared/protocol";
import { createUnlockedReporter, trackServerSession } from "./unlocked-report";

function stateFor(profileId: string | undefined, sessionId?: string): UnlockedState | null {
  if (!profileId) return null;
  return {
    profileId,
    bundle: { accountKeyB64: "a2V5", ...(sessionId ? { server: { sessionId } } : {}) },
  } as UnlockedState;
}

describe("createUnlockedReporter", () => {
  function setup() {
    let sessionId: string | undefined;
    const report = vi.fn();
    const update = createUnlockedReporter((profileId) => stateFor(profileId, sessionId), report);
    return {
      report,
      update: (unlocked: boolean, profileId?: string, serverSessionId?: string) => {
        sessionId = serverSessionId;
        update({ unlocked, profileId, serverSessionId });
      },
    };
  }

  it("reports an unlock once, however often the host re-renders", () => {
    const { report, update } = setup();
    update(true, "p1", "s1");
    update(true, "p1", "s1");
    update(true, "p1", "s1");
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(stateFor("p1", "s1"));
  });

  it("reports a swapped server session while the vault stays online", () => {
    const { report, update } = setup();
    update(true, "p1", "s1");
    update(true, "p1", "s2");
    expect(report).toHaveBeenLastCalledWith(stateFor("p1", "s2"));
    expect(report).toHaveBeenCalledTimes(2);
  });

  it("reports a dropped server session and another profile", () => {
    const { report, update } = setup();
    update(true, "p1", "s1");
    update(true, "p1");
    expect(report).toHaveBeenLastCalledWith(stateFor("p1"));
    update(true, "p2");
    expect(report).toHaveBeenLastCalledWith(stateFor("p2"));
  });

  it("reports a lock once, and nothing while it was never open", () => {
    const { report, update } = setup();
    update(false);
    expect(report).not.toHaveBeenCalled();
    update(true, "p1", "s1");
    update(false);
    update(false);
    expect(report).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenLastCalledWith(null);
    update(true, "p1", "s1");
    expect(report).toHaveBeenCalledTimes(3);
  });
});

describe("trackServerSession", () => {
  function session() {
    return {
      attachServer: vi.fn(async () => {}),
      linkServer: vi.fn(async () => {}),
      detachServer: vi.fn(),
      lock: vi.fn(),
    } as unknown as ContextType<typeof SessionContext>;
  }

  it("signals after attaching, linking and detaching", async () => {
    const inner = session();
    const onChange = vi.fn();
    const tracked = trackServerSession(inner, onChange);
    const key = new Uint8Array(32);

    await tracked.attachServer("s2", key, key);
    expect(inner.attachServer).toHaveBeenCalledWith("s2", key, key);
    expect(onChange).toHaveBeenCalledTimes(1);
    await tracked.linkServer("s3", key, key);
    tracked.detachServer();
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(tracked.lock).toBe(inner.lock);
  });

  it("signals when attaching throws", async () => {
    const inner = session();
    vi.mocked(inner.attachServer).mockRejectedValueOnce(new Error("bad key"));
    const onChange = vi.fn();
    const key = new Uint8Array(32);
    await expect(trackServerSession(inner, onChange).attachServer("s", key, key)).rejects.toThrow();
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
