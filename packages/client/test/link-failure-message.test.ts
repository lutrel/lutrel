import { describe, expect, it } from "vitest";
import {
  LINK_ACCOUNT_ERROR_MESSAGES,
  linkAccountErrorMessage,
  linkFailureMessage,
  PENDING_LINK_FAILED_NOTE,
} from "../src/hooks/use-link-account";

describe("linkFailureMessage (ADR 0008 D4, Linking)", () => {
  it("adds which kit holds while a pending link exists", () => {
    expect(linkFailureMessage("unreachable", false, true)).toBe(
      `${LINK_ACCOUNT_ERROR_MESSAGES.unreachable} ${PENDING_LINK_FAILED_NOTE}`,
    );
    expect(linkFailureMessage("unreachable", false, false)).toBe(
      LINK_ACCOUNT_ERROR_MESSAGES.unreachable,
    );
  });

  it("adds nothing where the message says it already", () => {
    expect(linkFailureMessage("wrong_password", true, true)).toBe(
      LINK_ACCOUNT_ERROR_MESSAGES.wrong_password,
    );
    expect(linkFailureMessage("unfinished", true, true)).toBe(
      linkAccountErrorMessage("unfinished", true),
    );
    expect(linkFailureMessage("registration_unconfirmed", true, true)).toBe(
      linkAccountErrorMessage("registration_unconfirmed", true),
    );
  });

  it("after an unfinished code step, says so and which key opens what", () => {
    for (const newKit of [false, true]) {
      const message = linkFailureMessage("second_factor", newKit, true);
      expect(message).toBe(linkAccountErrorMessage("second_factor", newKit));
      expect(message).toMatch(/two-factor/);
      expect(message).toMatch(/recovery key still opens this vault/);
      expect(message).not.toMatch(/couldn't be reached/);
    }
    expect(linkFailureMessage("second_factor", false, false)).not.toMatch(/emergency kit/);
    expect(linkFailureMessage("second_factor", true, true)).toMatch(/emergency kit/);
  });

  it("after an unfinished link, says other recovery keys stop working, with or without a new kit", () => {
    for (const newKit of [false, true])
      expect(linkAccountErrorMessage("unfinished", newKit)).toMatch(
        /recovery keys? .*from a server recovery or another device .*no longer work/,
      );
  });

  it("speaks of a kit after an unfinished link only when it made one", () => {
    expect(linkFailureMessage("unfinished", false, false)).not.toMatch(/kit|secret key|earlier/);
    expect(linkFailureMessage("unfinished", true, true)).toMatch(/emergency kit/);
  });
});
