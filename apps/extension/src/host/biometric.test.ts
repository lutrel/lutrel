import { describe, expect, it } from "vitest";
import { passwordWrapChanged } from "./biometric";

describe("passwordWrapChanged", () => {
  const seen = { profileId: "p1", wrap: "old" };

  it("is a new password wrap of the same profile", () => {
    expect(passwordWrapChanged(seen, { profileId: "p1", wrap: "new" })).toBe(true);
  });

  it("is nothing on the first sight of a profile, a switch or the same wrap", () => {
    expect(passwordWrapChanged(null, seen)).toBe(false);
    expect(passwordWrapChanged(seen, null)).toBe(false);
    expect(passwordWrapChanged(seen, { profileId: "p2", wrap: "new" })).toBe(false);
    expect(passwordWrapChanged(seen, { ...seen })).toBe(false);
  });
});
