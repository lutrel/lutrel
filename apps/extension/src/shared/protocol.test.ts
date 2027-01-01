import { describe, expect, it } from "vitest";
import {
  isCapturedLoginMessage,
  isFillCodeMessage,
  isFillMessage,
  isFillReply,
  isFrameShownMessage,
  isHostReply,
  isLoginFieldMessage,
  isLoginFieldReply,
  isMenuMessage,
  isPasskeyAbortMessage,
  isPasskeyCreateMessage,
  isPasskeyCreateReply,
  isPasskeyGetMessage,
  isPasskeyGetRequest,
  isPasskeyMessage,
  isPasskeyResultMessage,
  isPopupMessage,
  isPopupRequest,
  isSaveMessage,
  isSavePromptCheckMessage,
  isSavePromptMessage,
  isUnlockedChangedMessage,
  MAX_CAPTURED_LENGTH,
} from "./protocol";

describe("isPopupRequest", () => {
  it.each([
    { type: "status" },
    { type: "lock" },
    { type: "signIn", email: "a@example.com", password: "pw" },
    { type: "signIn", email: "a@example.com", password: "pw", secondFactorCode: "123456" },
    { type: "signIn", email: "a@example.com", password: "pw", secretKey: null },
    { type: "signIn", email: "a@example.com", password: "pw", secretKey: "L1-..." },
    { type: "secretKeyStored", profileId: "p1" },
    { type: "unlock", profileId: "p1", password: "pw" },
    { type: "unlock", profileId: "p1", password: "pw", secondFactorCode: "123456" },
    { type: "logins", query: "" },
    { type: "logins", query: "mail", pageUrl: "https://example.com/login" },
    { type: "credentials", recordId: "r1", purpose: "fill" },
    { type: "credentials", recordId: "r1", purpose: "copyUsername" },
    { type: "credentials", recordId: "r1", purpose: "copyPassword" },
    { type: "totp", recordId: "r1", purpose: "copy" },
    { type: "totp", recordId: "r1", purpose: "fill" },
    { type: "armClipboardClear" },
    { type: "pendingLogin" },
    { type: "savePending" },
    { type: "savePending", recordId: "r1" },
    { type: "dismissPending" },
    { type: "biometricPrompt", profileId: "p1" },
    { type: "pendingChanges", profileId: "p1" },
    { type: "removeProfile", profileId: "p1" },
    { type: "biometricUnlock", profileId: "p1", prfOutput: "cHJm" },
    {
      type: "biometricUnlock",
      profileId: "p1",
      prfOutput: "cHJm",
      assertion: { authenticatorData: "YQ==", clientDataJSON: "Yg==", signature: "Yw==" },
      secondFactorCode: "123456",
    },
    { type: "enrollBiometric", credentialId: "aWQ=", prfSalt: "c2FsdA==", prfOutput: "cHJm" },
    {
      type: "enrollBiometric",
      credentialId: "aWQ=",
      prfSalt: "c2FsdA==",
      prfOutput: "cHJm",
      publicKey: "a2V5",
      algorithm: -7,
    },
    { type: "removeBiometric" },
    { type: "desktopStatus" },
    { type: "desktopPair" },
    { type: "desktopPairCancel" },
    { type: "desktopUnlock", profileId: "p1" },
    { type: "desktopForget" },
  ])("accepts %o", (request) => {
    expect(isPopupRequest(request)).toBe(true);
  });

  it.each([
    ["a host-only request", { type: "restore", unlocked: { profileId: "p1", bundle: {} } }],
    ["an unknown type", { type: "export" }],
    ["a removal without a profile", { type: "removeProfile" }],
    ["an inherited key as type", { type: "toString" }],
    ["a missing field", { type: "signIn", email: "a@example.com" }],
    ["a field of the wrong type", { type: "unlock", profileId: 1, password: "pw" }],
    ["a wrong code type", { type: "unlock", profileId: "p1", password: "pw", secondFactorCode: 1 }],
    ["an extra field", { type: "status", unlocked: { profileId: "p1", bundle: {} } }],
    ["a host-only clipboard clear", { type: "clearClipboard" }],
    ["a search without a query", { type: "logins", pageUrl: "https://example.com" }],
    ["a page URL that isn't text", { type: "logins", query: "", pageUrl: 1 }],
    ["credentials without a record", { type: "credentials", purpose: "fill" }],
    ["credentials without a purpose", { type: "credentials", recordId: "r1" }],
    ["credentials for another purpose", { type: "credentials", recordId: "r1", purpose: "export" }],
    ["the old copy report", { type: "copied", secret: true }],
    ["a code without a record", { type: "totp", purpose: "copy" }],
    ["a code without a purpose", { type: "totp", recordId: "r1" }],
    ["a biometric unlock without its PRF output", { type: "biometricUnlock", profileId: "p1" }],
    ["a PRF output that isn't text", { type: "biometricUnlock", profileId: "p1", prfOutput: [1] }],
    [
      "an assertion without its signature",
      {
        type: "biometricUnlock",
        profileId: "p1",
        prfOutput: "cHJm",
        assertion: { authenticatorData: "YQ==", clientDataJSON: "Yg==" },
      },
    ],
    [
      "an assertion with an extra field",
      {
        type: "biometricUnlock",
        profileId: "p1",
        prfOutput: "cHJm",
        assertion: { authenticatorData: "YQ==", clientDataJSON: "Yg==", signature: "Yw==", x: "" },
      },
    ],
    [
      "an algorithm that isn't a number",
      { type: "enrollBiometric", credentialId: "a", prfSalt: "b", prfOutput: "c", algorithm: "-7" },
    ],
    [
      "an enrollment without its salt",
      { type: "enrollBiometric", credentialId: "a", prfOutput: "b" },
    ],
    ["a code for another purpose", { type: "totp", recordId: "r1", purpose: "secret" }],
    ["a code with an extra field", { type: "totp", recordId: "r1", purpose: "copy", secret: "x" }],
    ["an armed clear carrying the secret", { type: "armClipboardClear", text: "pw" }],
    ["a host-only save offer", { type: "saveOffer", login: { origin: "https://a.example" } }],
    ["a host-only save", { type: "saveLogin", login: { origin: "https://a.example" } }],
    ["a save naming its own origin", { type: "savePending", origin: "https://a.example" }],
    ["a desktop unlock without its profile", { type: "desktopUnlock" }],
    [
      "a desktop unlock carrying a bundle",
      { type: "desktopUnlock", profileId: "p1", bundle: { accountKeyB64: "a2V5" } },
    ],
    ["no type", {}],
    ["not an object", "status"],
  ])("rejects %s", (_, request) => {
    expect(isPopupRequest(request)).toBe(false);
  });
});

describe("isPopupMessage", () => {
  it("rejects a restore sent through the popup channel", () => {
    const restore = {
      type: "restore",
      unlocked: { profileId: "p1", bundle: { accountKeyB64: "a" } },
    };
    expect(isPopupMessage({ target: "background", request: restore })).toBe(false);
    expect(isPopupMessage({ target: "background", request: { type: "lock" } })).toBe(true);
    expect(isPopupMessage({ target: "host", request: { type: "lock" } })).toBe(false);
  });
});

describe("isFillMessage", () => {
  const fill = { origin: "https://example.com", username: "me", password: "pw" };

  it("takes one login for one origin", () => {
    expect(isFillMessage({ target: "content", fill })).toBe(true);
  });

  it.each([
    ["another target", { target: "background", fill }],
    ["no origin", { target: "content", fill: { username: "me", password: "pw" } }],
    ["a password that isn't text", { target: "content", fill: { ...fill, password: 1 } }],
    ["no fill", { target: "content" }],
  ])("rejects %s", (_, message) => {
    expect(isFillMessage(message)).toBe(false);
  });
});

describe("isFillCodeMessage", () => {
  const fillCode = { origin: "https://example.com", code: "123456" };

  it("takes one code for one origin", () => {
    expect(isFillCodeMessage({ target: "content", fillCode })).toBe(true);
    expect(isFillMessage({ target: "content", fillCode })).toBe(false);
  });

  it.each([
    ["another target", { target: "background", fillCode }],
    ["no origin", { target: "content", fillCode: { code: "123456" } }],
    ["a code that isn't text", { target: "content", fillCode: { ...fillCode, code: 123456 } }],
    ["a login fill", { target: "content", fill: { ...fillCode, username: "me", password: "pw" } }],
  ])("rejects %s", (_, message) => {
    expect(isFillCodeMessage(message)).toBe(false);
  });
});

describe("host messages", () => {
  it("need the report sequence number", () => {
    const status = { unlocked: false, activeProfileId: null, profiles: [] };
    expect(isHostReply({ status, unlocked: null, seq: 0 })).toBe(true);
    expect(isHostReply({ status, unlocked: null })).toBe(false);
    expect(isUnlockedChangedMessage({ target: "background", unlockedChanged: null, seq: 1 })).toBe(
      true,
    );
    expect(isUnlockedChangedMessage({ target: "background", unlockedChanged: null })).toBe(false);
  });
});

describe("inline menu messages", () => {
  it("takes a bare login field report from a content script", () => {
    expect(isLoginFieldMessage({ target: "background", loginField: true })).toBe(true);
    expect(
      isLoginFieldMessage({ target: "background", loginField: true, url: "https://bank.example" }),
    ).toBe(false);
    expect(isLoginFieldMessage({ target: "background", loginField: "yes" })).toBe(false);
    expect(isLoginFieldReply({ token: "t" })).toBe(true);
    expect(isLoginFieldReply({ token: "" })).toBe(false);
  });

  it.each([
    { type: "logins", token: "t" },
    { type: "fill", token: "t", recordId: "r1", confirmed: false },
  ])("takes the menu's %o", (menu) => {
    expect(isMenuMessage({ target: "background", menu })).toBe(true);
  });

  it.each([
    ["a page URL of its own", { type: "logins", token: "t", pageUrl: "https://bank.example" }],
    ["a fill without the confirm flag", { type: "fill", token: "t", recordId: "r1" }],
    ["a fill without a token", { type: "fill", recordId: "r1", confirmed: true }],
    ["a popup request", { type: "credentials", recordId: "r1", purpose: "fill" }],
  ])("rejects %s", (_, menu) => {
    expect(isMenuMessage({ target: "background", menu })).toBe(false);
  });

  it("reads the content script's fill answer", () => {
    expect(isFillReply({ filled: true })).toBe(true);
    expect(isFillReply({ filled: false, reason: "moved" })).toBe(true);
    expect(isFillReply({ filled: false, reason: "other" })).toBe(false);
    expect(isFillReply(undefined)).toBe(false);
  });
});

describe("save prompt messages", () => {
  const capturedLogin = { username: "me", password: "pw" };

  it("takes a captured username and password from a content script, nothing else", () => {
    expect(isCapturedLoginMessage({ target: "background", capturedLogin })).toBe(true);
    expect(
      isCapturedLoginMessage({
        target: "background",
        capturedLogin: { ...capturedLogin, username: "" },
      }),
    ).toBe(true);
  });

  it.each([
    [
      "an origin of its own",
      { target: "background", capturedLogin, origin: "https://bank.example" },
    ],
    [
      "an origin in the login",
      { target: "background", capturedLogin: { ...capturedLogin, origin: "https://bank.example" } },
    ],
    [
      "an empty password",
      { target: "background", capturedLogin: { username: "me", password: "" } },
    ],
    [
      "a password over a field's length",
      {
        target: "background",
        capturedLogin: { username: "me", password: "x".repeat(MAX_CAPTURED_LENGTH + 1) },
      },
    ],
    [
      "a username that isn't text",
      { target: "background", capturedLogin: { username: 1, password: "pw" } },
    ],
    ["another target", { target: "content", capturedLogin }],
  ])("rejects a capture with %s", (_, message) => {
    expect(isCapturedLoginMessage(message)).toBe(false);
  });

  it("takes bare checks only: from a page, and to the content script (no token)", () => {
    expect(isSavePromptCheckMessage({ target: "background", savePromptCheck: true })).toBe(true);
    expect(
      isSavePromptCheckMessage({ target: "background", savePromptCheck: true, tabId: 3 }),
    ).toBe(false);
    expect(isSavePromptMessage({ target: "content", savePrompt: true })).toBe(true);
    expect(isSavePromptMessage({ target: "content", savePrompt: "t" })).toBe(false);
    expect(isSavePromptMessage({ target: "content", savePrompt: true, token: "t" })).toBe(false);
  });

  it.each([
    { type: "offer", token: "t" },
    { type: "save", token: "t" },
    { type: "save", token: "t", recordId: "r1" },
    { type: "dismiss", token: "t" },
  ])("takes the save prompt's %o", (save) => {
    expect(isSaveMessage({ target: "background", save })).toBe(true);
  });

  it.each([
    ["a save without a token", { type: "save" }],
    ["a password of its own", { type: "save", token: "t", password: "pw" }],
    ["an origin of its own", { type: "offer", token: "t", origin: "https://bank.example" }],
  ])("rejects %s", (_, save) => {
    expect(isSaveMessage({ target: "background", save })).toBe(false);
  });
});

describe("passkey messages", () => {
  const REQUEST = {
    rpName: "Example",
    userId: "AQ",
    userName: "alice",
    userDisplayName: "Alice",
    challenge: "AgICAg",
    algorithms: [-7],
    residentKey: "required",
    excludeCredentials: [],
    credProps: false,
  };
  const create = (passkeyCreate: unknown) => ({ target: "background", passkeyCreate });

  it("takes a request with exactly its fields, within WebAuthn's limits", () => {
    expect(isPasskeyCreateMessage(create(REQUEST))).toBe(true);
    expect(isPasskeyCreateMessage(create({ ...REQUEST, rpId: "example.com" }))).toBe(true);
    expect(isPasskeyCreateMessage({ ...create(REQUEST), origin: "https://bank.com" })).toBe(false);
    expect(isPasskeyCreateMessage(create({ ...REQUEST, origin: "https://bank.com" }))).toBe(false);
    expect(isPasskeyCreateMessage(create({ ...REQUEST, userId: "" }))).toBe(false);
    expect(isPasskeyCreateMessage(create({ ...REQUEST, userId: "A".repeat(87) }))).toBe(false);
    expect(isPasskeyCreateMessage(create({ ...REQUEST, challenge: "not base64url!" }))).toBe(false);
    expect(isPasskeyCreateMessage(create({ ...REQUEST, algorithms: [-7.5] }))).toBe(false);
    expect(isPasskeyCreateMessage(create({ ...REQUEST, userName: "x".repeat(1025) }))).toBe(false);
    expect(
      isPasskeyCreateMessage(create({ ...REQUEST, excludeCredentials: Array(65).fill("AQ") })),
    ).toBe(false);
    expect(isPasskeyCreateMessage(create({ ...REQUEST, requireResidentKey: false }))).toBe(false);
  });

  it("reads the background's answer, the abort and the result", () => {
    expect(isPasskeyCreateReply({ token: "t" })).toBe(true);
    expect(isPasskeyCreateReply({ native: true })).toBe(true);
    expect(isPasskeyCreateReply({ token: "" })).toBe(false);
    expect(isPasskeyAbortMessage({ target: "background", passkeyAbort: true })).toBe(true);
    expect(isPasskeyAbortMessage({ target: "background", passkeyAbort: true, x: 1 })).toBe(false);

    const result = (value: unknown) => ({
      target: "content",
      passkeyResult: { token: "t", result: value },
    });
    expect(isPasskeyResultMessage(result({ native: true }))).toBe(true);
    expect(isPasskeyResultMessage(result({ error: "InvalidStateError" }))).toBe(true);
    expect(isPasskeyResultMessage(result({ error: "SecurityError" }))).toBe(false);
    const credential = {
      credentialId: "AQ",
      clientDataJSON: "e30",
      attestationObject: "oA",
      authenticatorData: "AA",
      publicKey: "BA",
      algorithm: -7,
      transports: ["internal"],
    };
    expect(isPasskeyResultMessage(result({ credential }))).toBe(true);
    expect(isPasskeyResultMessage(result({ credential: { ...credential, algorithm: "x" } }))).toBe(
      false,
    );
  });

  it("takes the prompt's four requests by token, and its frame-shown check", () => {
    for (const type of ["offer", "create", "native", "cancel"])
      expect(isPasskeyMessage({ target: "background", passkey: { type, token: "t" } })).toBe(true);
    expect(
      isPasskeyMessage({ target: "background", passkey: { type: "delete", token: "t" } }),
    ).toBe(false);
    expect(
      isPasskeyMessage({ target: "background", passkey: { type: "offer", token: "t", rpId: "x" } }),
    ).toBe(false);
    expect(
      isFrameShownMessage({ target: "content", frameShown: { page: "passkey", frameId: 3 } }),
    ).toBe(true);
  });
});

describe("passkey sign-in messages", () => {
  const GET = { challenge: "AgICAg", allowCredentials: ["BAU"], rpId: "example.com" };

  it("takes a get request of exactly its fields, within WebAuthn's limits", () => {
    expect(isPasskeyGetRequest(GET)).toBe(true);
    expect(isPasskeyGetRequest({ challenge: "AgICAg", allowCredentials: [] })).toBe(true);
    expect(isPasskeyGetRequest({ ...GET, extra: 1 })).toBe(false);
    expect(isPasskeyGetRequest({ ...GET, challenge: "" })).toBe(false);
    expect(isPasskeyGetRequest({ ...GET, allowCredentials: ["!"] })).toBe(false);
    expect(isPasskeyGetRequest({ ...GET, allowCredentials: Array(65).fill("BAU") })).toBe(false);
    expect(isPasskeyGetRequest({ ...GET, rpId: "x".repeat(254) })).toBe(false);
  });

  it("takes the content script's get message and nothing beside it", () => {
    expect(isPasskeyGetMessage({ target: "background", passkeyGet: GET })).toBe(true);
    expect(isPasskeyGetMessage({ target: "background", passkeyGet: GET, origin: "x" })).toBe(false);
    expect(isPasskeyGetMessage({ target: "background", passkeyGet: { challenge: "" } })).toBe(
      false,
    );
  });

  it("takes the prompt's sign with a credential id only", () => {
    const sign = { type: "sign", token: "t", credentialId: "BAU" };
    expect(isPasskeyMessage({ target: "background", passkey: sign })).toBe(true);
    expect(isPasskeyMessage({ target: "background", passkey: { type: "sign", token: "t" } })).toBe(
      false,
    );
    expect(isPasskeyMessage({ target: "background", passkey: { ...sign, credentialId: "" } })).toBe(
      false,
    );
    expect(
      isPasskeyMessage({
        target: "background",
        passkey: { type: "offer", token: "t", credentialId: "BAU" },
      }),
    ).toBe(false);
  });

  it("takes an assertion result for the requesting frame", () => {
    const assertion = {
      credentialId: "BAU",
      clientDataJSON: "e30",
      authenticatorData: "AA",
      signature: "MEQ",
    };
    const message = (result: unknown) => ({
      target: "content",
      passkeyResult: { token: "t", result },
    });
    expect(isPasskeyResultMessage(message({ assertion }))).toBe(true);
    expect(isPasskeyResultMessage(message({ assertion: { ...assertion, userHandle: "AQ" } }))).toBe(
      true,
    );
    expect(isPasskeyResultMessage(message({ assertion: { ...assertion, signature: 1 } }))).toBe(
      false,
    );
  });
});
