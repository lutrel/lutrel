import { describe, expect, it } from "vitest";
import { type FirstSyncInput, isFirstSyncPending } from "./first-sync";

const never: FirstSyncInput = {
  mode: "online",
  status: { phase: "syncing", paused: false, enabled: true, lastSyncedAt: null },
  cursors: {},
};
const status = (s: Partial<FirstSyncInput["status"]>) => ({ ...never.status, ...s });

describe("isFirstSyncPending", () => {
  it("is true while an online profile has no cursor", () => {
    expect(isFirstSyncPending(never)).toBe(true);
    expect(
      isFirstSyncPending({
        ...never,
        status: status({ phase: "offline", enabled: false }),
      }),
    ).toBe(true);
  });

  it("is false once a sync stored a cursor, also after a restart", () => {
    expect(
      isFirstSyncPending({ ...never, cursors: { vault: 0 }, status: status({ phase: "idle" }) }),
    ).toBe(false);
  });

  it("stays true while the first pull runs, though a page stored a cursor", () => {
    expect(isFirstSyncPending({ ...never, cursors: { vault: 5 } })).toBe(true);
    expect(
      isFirstSyncPending({
        ...never,
        cursors: { vault: 5 },
        status: status({ phase: "idle", lastSyncedAt: 1 }),
      }),
    ).toBe(false);
    expect(
      isFirstSyncPending({ ...never, cursors: { vault: 5 }, status: status({ lastSyncedAt: 1 }) }),
    ).toBe(false);
  });

  it("is false where no sync ends it by itself", () => {
    expect(isFirstSyncPending({ ...never, mode: "local" })).toBe(false);
    expect(isFirstSyncPending({ ...never, mode: "offline" })).toBe(false);
    expect(isFirstSyncPending({ ...never, mode: undefined })).toBe(false);
    expect(isFirstSyncPending({ ...never, status: status({ paused: true }) })).toBe(false);
    expect(isFirstSyncPending({ ...never, status: status({ phase: "error" }) })).toBe(false);
    expect(isFirstSyncPending({ ...never, status: status({ phase: "offline" }) })).toBe(false);
  });
});
