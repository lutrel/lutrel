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
      LINK_ACCOUNT_ERROR_MESSAGES.unfinished,
    );
    expect(linkFailureMessage("registration_unconfirmed", true, true)).toBe(
      linkAccountErrorMessage("registration_unconfirmed", true),
    );
  });
});
