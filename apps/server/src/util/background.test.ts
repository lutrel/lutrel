import { describe, expect, it } from "vitest";
import { backgroundSettled, inBackground } from "./background";

describe("background work", () => {
  it("settles only once all of it ended, work started meanwhile and failures included", async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    let settled = false;

    inBackground(first.promise);
    const waiting = backgroundSettled().then(() => {
      settled = true;
    });
    inBackground(second.promise);
    first.reject(new Error("failed"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    second.resolve();
    await waiting;
    expect(settled).toBe(true);
  });
});
