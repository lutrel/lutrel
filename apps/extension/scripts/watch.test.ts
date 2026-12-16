import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coalesce, isSourceChange } from "./watch.ts";

describe("isSourceChange", () => {
  it.each([
    ["popup/App.tsx", true],
    ["client/src/index.ts", true],
    [null, true],
    ["store/node_modules/x/index.js", false],
    ["ui/dist/index.js", false],
    ["client/.turbo/turbo-build.log", false],
    ["crypto/src/wrap.test.ts", false],
  ])("%s → %s", (file, expected) => {
    expect(isSourceChange(file)).toBe(expected);
  });
});

describe("coalesce", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("runs once for a burst of triggers", async () => {
    const run = vi.fn(async () => {});
    const trigger = coalesce(run, 100);
    trigger();
    trigger();
    trigger();
    await vi.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("runs once more after a run that a trigger arrived during, never two at a time", async () => {
    let active = 0;
    let maxActive = 0;
    const run = vi.fn(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      active--;
    });
    const trigger = coalesce(run, 100);
    trigger();
    await vi.advanceTimersByTimeAsync(200);
    trigger();
    trigger();
    await vi.advanceTimersByTimeAsync(3000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(maxActive).toBe(1);
  });
});
