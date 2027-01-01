import type { LoginError, SessionMode, UnlockError } from "@repo/client";
import type { DeviceAssertion } from "@repo/crypto";
import { MAX_FIELD_LENGTH } from "@repo/schema";
import type { LoginBundle, ProfileMode } from "@repo/store";
import { fromBase64Url } from "./base64url";
import type {
  PasskeyAssertion,
  PasskeyCreateRequest,
  PasskeyCredential,
  PasskeyGetRequest,
  PasskeyResult,
} from "./webauthn-bridge";

/** A profile on this device, as the popup lists it. */
export type ProfileSummary = {
  profileId: string;
  mode: ProfileMode;
  email: string | null;
  label: string;
};

export type VaultStatus = {
  unlocked: boolean;
  /** Undefined while locked. */
  mode?: SessionMode;
  activeProfileId: string | null;
  profiles: ProfileSummary[];
  /** The active profile has a biometric enrollment (Touch ID unlock). */
  biometric?: true;
  /** Its credential also signs in to the server (device login), so a Touch ID unlock syncs. */
  biometricLogin?: true;
};

/**
 * What the WebAuthn prompt of a profile's biometric unlock needs; none of it opens anything alone.
 * `challenge` (base64): the device login the host started, for the assertion to sign.
 */
export type BiometricPrompt = { credentialId: string; prfSalt: string; challenge?: string };

/**
 * Why a sign-in or unlock didn't open the vault. `second_factor_required`: the account asks for a
 * code and none was sent; `second_factor_invalid`: the code sent was wrong.
 */
export type SignInError =
  | LoginError
  | UnlockError
  | "second_factor_required"
  | "second_factor_invalid";

/**
 * A login as the popup lists it: never its password. `fitsPage`: a website of it fits the current
 * tab (`loginFitsPage`), so a fill needs no confirm.
 */
export type LoginItem = {
  recordId: string;
  title: string;
  username?: string;
  host?: string;
  fitsPage?: boolean;
  /** A website of it has the page's exact origin (`loginMatchesOrigin`): the inline menu fills it on one click. */
  sameOrigin?: boolean;
  /** The login has a TOTP secret: the popup can ask for its current code (never the secret). */
  hasTotp?: boolean;
};

/**
 * `suggested`: the logins for the current tab's website; `results`: the search's (all, A–Z, without one).
 * `syncing`: the profile has never synced, so the list may miss records the first sync brings.
 */
export type LoginList = { suggested: LoginItem[]; results: LoginItem[]; syncing?: true };

/** One login's username and password, asked for a copy or a fill. */
export type Credentials = { username: string; password: string };

/** What the popup asks a login's credentials for: a password copy arms the clipboard clear first. */
export type CredentialsPurpose = "fill" | "copyUsername" | "copyPassword";

/** What the popup asks a login's current TOTP code for: a copy arms the clipboard clear first. */
export type TotpPurpose = "copy" | "fill";

/** A login's current TOTP code and the seconds it stays valid; its secret stays in the host. */
export type TotpCode = { code: string; expiresIn: number };

/** A login the content script saw submitted in its frame: what the user typed there. */
export type CapturedLogin = { username: string; password: string };

/** A captured login with the origin of the frame the browser reported for it (never the page's word). */
export type OriginLogin = CapturedLogin & { origin: string };

/** A login the user can pick for an update: never its password. */
export type SaveChoice = { recordId: string; title: string; username?: string };

/**
 * What the save prompt offers for a captured login: a new login for the frame's origin, or the new
 * password for a login saved for exactly that origin with that username. A login captured without
 * a username (a change-password form) updates the origin's one writable login, or asks which (`choose`).
 */
export type SaveOffer =
  | { kind: "save" }
  | { kind: "update"; recordId: string; title: string }
  | { kind: "choose"; logins: SaveChoice[] };

/**
 * The desktop app link as the popup sees it. `available`: the app's native messaging host answers
 * (the app is installed); `code`: a pairing waits for the user to type it into the app;
 * `outcome`: how the last pairing ended, told once.
 */
export type DesktopStatus = {
  available: boolean;
  paired: boolean;
  code?: string;
  outcome?: DesktopPairingOutcome;
};

/**
 * `locked`: the app has no open vault (or isn't running); `busy`: another pairing runs there;
 * `timeout`: the app didn't answer in time; `unavailable`: the host didn't answer.
 */
export type DesktopPairingOutcome =
  | "paired"
  | "refused"
  | "locked"
  | "busy"
  | "timeout"
  | "unavailable"
  | "failed";

/** Why an unlock through the desktop app didn't open the vault; `not_paired` dropped the pairing. */
export type DesktopUnlockError = "locked" | "not_paired" | "unavailable" | "failed";

/** A save offer as the popup and the save prompt show it: never the password. */
export type SaveOfferView = SaveOffer & { host: string; username: string };

/** What the popup asks the background. */
export type PopupRequest =
  | { type: "status" }
  | {
      type: "signIn";
      email: string;
      password: string;
      /** The secret key as typed (ADR 0008 D4): `null` none, absent the profile's stored one. */
      secretKey?: string | null;
      secondFactorCode?: string;
    }
  | { type: "secretKeyStored"; profileId: string }
  | { type: "unlock"; profileId: string; password: string; secondFactorCode?: string }
  | { type: "lock" }
  | { type: "logins"; query: string; pageUrl?: string }
  | { type: "credentials"; recordId: string; purpose: CredentialsPurpose }
  | { type: "totp"; recordId: string; purpose: TotpPurpose }
  | { type: "armClipboardClear" }
  | { type: "pendingLogin" }
  | { type: "savePending"; recordId?: string }
  | { type: "dismissPending" }
  | { type: "biometricPrompt"; profileId: string }
  | {
      type: "biometricUnlock";
      profileId: string;
      prfOutput: string;
      assertion?: DeviceAssertion;
      secondFactorCode?: string;
    }
  | {
      type: "enrollBiometric";
      credentialId: string;
      prfSalt: string;
      prfOutput: string;
      publicKey?: string;
      algorithm?: number;
    }
  | { type: "removeBiometric" }
  | { type: "pendingChanges"; profileId: string }
  | { type: "removeProfile"; profileId: string }
  | { type: "desktopStatus" }
  | { type: "desktopPair" }
  | { type: "desktopPairCancel" }
  | { type: "desktopUnlock"; profileId: string }
  | { type: "desktopForget" };

export type PopupReply = {
  status: VaultStatus;
  error?: SignInError;
  logins?: LoginList;
  /** Missing for a login that isn't in the open vault. */
  credentials?: Credentials;
  /** Missing for a login without a TOTP secret (or one whose codes can't be made). */
  totp?: TotpCode;
  /** The captured login waiting for a save or update, once unlocked. */
  pendingLogin?: SaveOfferView;
  /** A `secretKeyStored`'s answer: the profile keeps a secret key. */
  secretKeyStored?: boolean;
  /** Whether a `savePending` saved the login. */
  saved?: boolean;
  /** A `pendingChanges`' answer: what removing the profile would lose; missing when not counted. */
  pendingChanges?: number;
  /** Whether a `removeProfile` deleted the profile from this device. */
  removed?: boolean;
  /** A `biometricPrompt`'s answer; missing for a profile without an enrollment. */
  biometricPrompt?: BiometricPrompt;
  /** The desktop app link, for its requests (`desktop*`). */
  desktop?: DesktopStatus;
  desktopError?: DesktopUnlockError;
};

/**
 * The unlocked vault as the background keeps it in `storage.session` (memory only): the profile and
 * its login bundle (account key, server session). Never sent to the popup.
 */
export type UnlockedState = { profileId: string; bundle: LoginBundle };

/** What the background asks the vault host (offscreen document on Chrome, event page on Firefox). */
export type HostRequest =
  | PopupRequest
  | { type: "restore"; unlocked: UnlockedState }
  | { type: "clearClipboard" }
  | { type: "saveOffer"; login: OriginLogin }
  | { type: "saveLogin"; login: OriginLogin; recordId?: string }
  | { type: "passkeyOffer"; rpId: string; excludeCredentials: string[] }
  | { type: "createPasskey"; request: PasskeyCreateRequest; rpId: string; origin: string }
  | { type: "passkeyAccounts"; rpId: string; allowCredentials: string[] }
  | {
      type: "signPasskey";
      request: PasskeyGetRequest;
      rpId: string;
      origin: string;
      credentialId: string;
    };

/**
 * `unlocked`: the state to keep after the request, null once locked. `seq`: how many
 * `unlockedChanged` reports the host had sent when it read that state; a report up to it is older.
 */
export type HostReply = PopupReply & {
  unlocked: UnlockedState | null;
  seq: number;
  /** Missing when the vault is locked or already holds the login as captured. */
  saveOffer?: SaveOffer;
  /** The passkey `createPasskey` saved: what the page gets, never its private key. */
  passkey?: PasskeyCredential;
  /** The vault holds one of the request's `excludeCredentials` for its rpId. */
  passkeyExists?: true;
  /** The passkeys a sign-in may use (`passkeyAccounts`); missing while locked. */
  passkeyAccounts?: PasskeyAccount[];
  /** The assertion `signPasskey` signed, after the record's sign count was saved. */
  assertion?: PasskeyAssertion;
};

/** The host's own change to the unlocked state; `seq` counts the host's reports, from 1. */
export type UnlockedChanged = { unlockedChanged: UnlockedState | null; seq: number };

/** Runtime messages, by who they are for. */
export type ExtensionMessage =
  | { target: "background"; request: PopupRequest }
  | ({ target: "background" } & UnlockedChanged)
  | { target: "host"; request: HostRequest };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const isString = (value: unknown) => typeof value === "string";
const isOptionalString = (value: unknown) => value === undefined || isString(value);
const isOptionalSecretKey = (value: unknown) => value === null || isOptionalString(value);
const isOptionalNumber = (value: unknown) => value === undefined || Number.isInteger(value);
const ASSERTION_FIELDS = ["authenticatorData", "clientDataJSON", "signature"];
const isOptionalAssertion = (value: unknown) =>
  value === undefined ||
  (isRecord(value) &&
    Object.keys(value).length === ASSERTION_FIELDS.length &&
    ASSERTION_FIELDS.every((key) => isString(value[key])));
const PURPOSES = new Set<unknown>([
  "fill",
  "copyUsername",
  "copyPassword",
] satisfies CredentialsPurpose[]);
const TOTP_PURPOSES = new Set<unknown>(["copy", "fill"] satisfies TotpPurpose[]);

type FieldChecks = Record<string, (value: unknown) => boolean>;

/**
 * The popup's requests and their fields: anything else (e.g. `restore`, `clearClipboard`) never
 * reaches the host.
 */
const POPUP_REQUEST_FIELDS: Record<PopupRequest["type"], FieldChecks> = {
  status: {},
  signIn: {
    email: isString,
    password: isString,
    secretKey: isOptionalSecretKey,
    secondFactorCode: isOptionalString,
  },
  secretKeyStored: { profileId: isString },
  unlock: { profileId: isString, password: isString, secondFactorCode: isOptionalString },
  lock: {},
  logins: { query: isString, pageUrl: isOptionalString },
  credentials: { recordId: isString, purpose: (value) => PURPOSES.has(value) },
  totp: { recordId: isString, purpose: (value) => TOTP_PURPOSES.has(value) },
  armClipboardClear: {},
  pendingLogin: {},
  savePending: { recordId: isOptionalString },
  dismissPending: {},
  biometricPrompt: { profileId: isString },
  // The PRF output (base64) opens the account key: it goes from the prompting page to the host only.
  biometricUnlock: {
    profileId: isString,
    prfOutput: isString,
    assertion: isOptionalAssertion,
    secondFactorCode: isOptionalString,
  },
  enrollBiometric: {
    credentialId: isString,
    prfSalt: isString,
    prfOutput: isString,
    publicKey: isOptionalString,
    algorithm: isOptionalNumber,
  },
  removeBiometric: {},
  pendingChanges: { profileId: isString },
  removeProfile: { profileId: isString },
  desktopStatus: {},
  desktopPair: {},
  desktopPairCancel: {},
  desktopUnlock: { profileId: isString },
  desktopForget: {},
};

/** A request of one of the table's types, with exactly its fields. */
function hasFields(value: unknown, table: Record<string, FieldChecks>): boolean {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  if (!Object.hasOwn(table, value.type)) return false;
  const fields = table[value.type] ?? {};
  const known = Object.keys(value).every((key) => key === "type" || Object.hasOwn(fields, key));
  return known && Object.entries(fields).every(([key, check]) => check(value[key]));
}

export function isPopupRequest(value: unknown): value is PopupRequest {
  return hasFields(value, POPUP_REQUEST_FIELDS);
}

export function isPopupMessage(
  message: unknown,
): message is { target: "background"; request: PopupRequest } {
  return isRecord(message) && message.target === "background" && isPopupRequest(message.request);
}

export function isUnlockedChangedMessage(
  message: unknown,
): message is { target: "background" } & UnlockedChanged {
  return (
    isRecord(message) &&
    message.target === "background" &&
    "unlockedChanged" in message &&
    typeof message.seq === "number"
  );
}

export function isHostMessage(
  message: unknown,
): message is { target: "host"; request: HostRequest } {
  return (
    isRecord(message) &&
    message.target === "host" &&
    isRecord(message.request) &&
    typeof message.request.type === "string"
  );
}

export function isUnlockedState(value: unknown): value is UnlockedState {
  return (
    isRecord(value) &&
    typeof value.profileId === "string" &&
    isRecord(value.bundle) &&
    typeof value.bundle.accountKeyB64 === "string"
  );
}

export function isHostReply(value: unknown): value is HostReply {
  return (
    isRecord(value) &&
    isRecord(value.status) &&
    "unlocked" in value &&
    typeof value.seq === "number"
  );
}

/**
 * The popup's fill for the content script of the tab's top frame: the one login the user chose,
 * for the page origin the popup saw (the tab may have navigated since).
 */
export type FillMessage = { target: "content"; fill: Credentials & { origin: string } };

/** The popup's fill of one login's current TOTP code into the page's one-time-code field. */
export type FillCodeMessage = { target: "content"; fillCode: { code: string; origin: string } };

/** `moved`: the tab's page no longer has the origin the popup saw, so nothing was filled. */
export type FillReply = { filled: true } | { filled: false; reason: "no_form" | "moved" };

export function isFillMessage(message: unknown): message is FillMessage {
  if (!isRecord(message) || message.target !== "content" || !isRecord(message.fill)) return false;
  const { origin, username, password } = message.fill;
  return isString(origin) && isString(username) && isString(password);
}

export function isFillCodeMessage(message: unknown): message is FillCodeMessage {
  if (!isRecord(message) || message.target !== "content" || !isRecord(message.fillCode))
    return false;
  const { origin, code } = message.fillCode;
  return isString(origin) && isString(code);
}

export type Sender = { id?: string; url?: string };

/**
 * Only the extension's own pages (popup, offscreen document, background) may talk to the background
 * or the host: a content script runs in a web page, its sender URL is the page's.
 */
export function isExtensionPage(sender: Sender, extensionId: string, extensionOrigin: string) {
  return sender.id === extensionId && sender.url?.startsWith(extensionOrigin) === true;
}

/**
 * The content script's only message to the background: a login field has focus in its frame. It
 * carries nothing; the background reads the frame from the sender the browser reports.
 */
export type LoginFieldMessage = { target: "background"; loginField: true };

/** The background's answer: the token the frame's menu iframe asks with (`menu/index.html#<token>`). */
export type LoginFieldReply = { token: string };

export function isLoginFieldMessage(message: unknown): message is LoginFieldMessage {
  return (
    isRecord(message) &&
    message.target === "background" &&
    message.loginField === true &&
    Object.keys(message).length === 2
  );
}

export function isFillReply(value: unknown): value is FillReply {
  return (
    isRecord(value) &&
    (value.filled === true ||
      (value.filled === false && (value.reason === "no_form" || value.reason === "moved")))
  );
}

export function isLoginFieldReply(value: unknown): value is LoginFieldReply {
  return isRecord(value) && isString(value.token) && value.token !== "";
}

/**
 * What the inline menu (an extension page in an iframe) asks the background, by the token of the
 * frame it was opened for. `confirmed`: the user confirmed a fill the menu marked `confirm`.
 */
export type MenuRequest =
  | { type: "logins"; token: string }
  | { type: "fill"; token: string; recordId: string; confirmed: boolean };

/** A login as the inline menu lists it. `confirm`: it fills only after the user confirms. */
export type MenuItem = {
  recordId: string;
  title: string;
  username?: string;
  host?: string;
  confirm: boolean;
};

/** The frame the menu was opened for. `crossOrigin`: a frame whose origin differs from the top page's. */
export type MenuPage = { host: string; crossOrigin: boolean };

/**
 * `not_listed`: the login isn't offered for the frame (anymore); `confirm`: it needs the user's confirm;
 * `hidden`: the content script didn't see the menu's iframe shown, unobscured, for `MIN_VISIBLE_MS`.
 */
export type MenuFillOutcome =
  | "filled"
  | "hidden"
  | "no_form"
  | "moved"
  | "no_script"
  | "not_listed"
  | "confirm";

/** `gone`: the background doesn't know the token (anymore): the field has to be focused again. */
export type MenuReply =
  | { state: "gone" }
  | { state: "locked" }
  | { state: "open"; page: MenuPage; logins: MenuItem[] }
  | { state: "fill"; outcome: MenuFillOutcome };

const MENU_REQUEST_FIELDS: Record<MenuRequest["type"], FieldChecks> = {
  logins: { token: isString },
  fill: { token: isString, recordId: isString, confirmed: (value) => typeof value === "boolean" },
};

export function isMenuMessage(
  message: unknown,
): message is { target: "background"; menu: MenuRequest } {
  return (
    isRecord(message) &&
    message.target === "background" &&
    hasFields(message.menu, MENU_REQUEST_FIELDS)
  );
}

/** The inline menu asks the content script of its frame to close it (no data: the page may read it). */
export const MENU_CLOSE = "lutrel:close-menu";

/** The longest username or password a capture carries: a record field's limit. */
export const MAX_CAPTURED_LENGTH = MAX_FIELD_LENGTH;

/**
 * The content script's report of a submitted login form in its frame. The background takes the
 * frame's origin from the sender the browser reports, never from the message.
 */
export type CapturedLoginMessage = { target: "background"; capturedLogin: CapturedLogin };

const isCapturedField = (value: unknown, min: number) =>
  isString(value) && value.length >= min && value.length <= MAX_CAPTURED_LENGTH;

export function isCapturedLoginMessage(message: unknown): message is CapturedLoginMessage {
  if (!isRecord(message) || message.target !== "background" || Object.keys(message).length !== 2)
    return false;
  const login = message.capturedLogin;
  return (
    isRecord(login) &&
    Object.keys(login).length === 2 &&
    isCapturedField(login.username, 0) &&
    isCapturedField(login.password, 1)
  );
}

/** The top frame's content script asks once per page whether a save prompt waits for its tab. */
export type SavePromptCheckMessage = { target: "background"; savePromptCheck: true };

export function isSavePromptCheckMessage(message: unknown): message is SavePromptCheckMessage {
  return (
    isRecord(message) &&
    message.target === "background" &&
    message.savePromptCheck === true &&
    Object.keys(message).length === 2
  );
}

/** The background tells the top frame's content script to ask for the save prompt (a check). */
export type SavePromptMessage = { target: "content"; savePrompt: true };

export function isSavePromptMessage(message: unknown): message is SavePromptMessage {
  return (
    isRecord(message) &&
    message.target === "content" &&
    message.savePrompt === true &&
    Object.keys(message).length === 2
  );
}

/** What the save prompt (an extension page in an iframe) asks the background, by its token. */
export type SaveRequest =
  | { type: "offer"; token: string }
  | { type: "save"; token: string; recordId?: string }
  | { type: "dismiss"; token: string };

/**
 * `gone`: nothing waits for this token (anymore): saved, dismissed, expired or locked away.
 * `hidden`: nothing saved, the top frame's content script didn't see the prompt shown long enough.
 */
export type SaveReply =
  | { state: "gone" }
  | { state: "hidden" }
  | { state: "locked" }
  | { state: "open"; offer: SaveOfferView }
  | { state: "saved" }
  | { state: "failed" };

const SAVE_REQUEST_FIELDS: Record<SaveRequest["type"], FieldChecks> = {
  offer: { token: isString },
  save: { token: isString, recordId: isOptionalString },
  dismiss: { token: isString },
};

export function isSaveMessage(
  message: unknown,
): message is { target: "background"; save: SaveRequest } {
  return (
    isRecord(message) &&
    message.target === "background" &&
    hasFields(message.save, SAVE_REQUEST_FIELDS)
  );
}

/** The save prompt asks the content script of the top frame to close it (no data: the page may read it). */
export const SAVE_PROMPT_CLOSE = "lutrel:close-save-prompt";

/** Asks the content script that framed this extension page to close it; the message carries no data. */
export function askFrameOwnerToClose(
  message: typeof MENU_CLOSE | typeof SAVE_PROMPT_CLOSE | typeof PASSKEY_PROMPT_CLOSE,
): void {
  // The framing page's origin is unknown here and the message is public; the receiver checks event.source.
  // nosemgrep: javascript.browser.security.wildcard-postmessage-configuration.wildcard-postmessage-configuration
  window.parent.postMessage(message, "*");
}

/**
 * How long the inline menu or the save prompt must have been on screen, unobscured, before a click
 * in it counts: a page can't fade or cover it for the click and show it just before.
 */
export const MIN_VISIBLE_MS = 500;

/** The extension pages a content script frames into a web page. */
export type FramedPage = "menu" | "save" | "passkey";

const FRAMED_PAGES = new Set<unknown>(["menu", "save", "passkey"] satisfies FramedPage[]);

/**
 * The background asks a content script whether its menu (or the top frame's save prompt) iframe was
 * shown, unobscured, for `MIN_VISIBLE_MS`. `frameId`: the frame the page's token is bound to.
 */
export type FrameShownMessage = {
  target: "content";
  frameShown: { page: FramedPage; frameId: number };
};

export type FrameShownReply = { shown: boolean };

export function isFrameShownMessage(message: unknown): message is FrameShownMessage {
  if (!isRecord(message) || message.target !== "content" || !isRecord(message.frameShown))
    return false;
  const { page, frameId } = message.frameShown;
  return FRAMED_PAGES.has(page) && typeof frameId === "number";
}

export function isFrameShownReply(value: unknown): value is FrameShownReply {
  return isRecord(value) && typeof value.shown === "boolean";
}

/** A WebAuthn credential id is at most 1023 bytes: 1364 in base64url. */
const MAX_CREDENTIAL_ID_LENGTH = 1364;
/** WebAuthn's `user.id` is at most 64 bytes. */
const MAX_USER_ID_BYTES = 64;
const MAX_RP_ID_LENGTH = 253;
const MAX_ALGORITHMS = 32;
const MAX_EXCLUDED = 64;
const MAX_OPTION_LENGTH = 32;

const isLimited = (value: unknown, min: number, max: number) =>
  isString(value) && value.length >= min && value.length <= max;

function isBase64Url(value: unknown, maxBytes: number): boolean {
  if (!isLimited(value, 1, MAX_CREDENTIAL_ID_LENGTH)) return false;
  const bytes = fromBase64Url(value as string);
  return bytes !== undefined && bytes.length > 0 && bytes.length <= maxBytes;
}

const isOption = (value: unknown) => value === undefined || isLimited(value, 0, MAX_OPTION_LENGTH);
const isListOf = (value: unknown, max: number, check: (item: unknown) => boolean) =>
  Array.isArray(value) && value.length <= max && value.every(check);

const isRpId = (value: unknown) => value === undefined || isLimited(value, 1, MAX_RP_ID_LENGTH);
const isChallenge = (value: unknown) => isBase64Url(value, MAX_CREDENTIAL_ID_LENGTH);
const isCredentialIds = (value: unknown) =>
  isListOf(value, MAX_EXCLUDED, (id) => isBase64Url(id, MAX_CREDENTIAL_ID_LENGTH));

const PASSKEY_REQUEST_FIELDS: FieldChecks = {
  rpId: isRpId,
  rpName: (value) => isLimited(value, 0, MAX_FIELD_LENGTH),
  userId: (value) => isBase64Url(value, MAX_USER_ID_BYTES),
  userName: (value) => isLimited(value, 0, MAX_FIELD_LENGTH),
  userDisplayName: (value) => isLimited(value, 0, MAX_FIELD_LENGTH),
  challenge: isChallenge,
  algorithms: (value) => isListOf(value, MAX_ALGORITHMS, Number.isInteger),
  residentKey: isOption,
  requireResidentKey: (value) => value === undefined || value === true,
  userVerification: isOption,
  attachment: isOption,
  excludeCredentials: isCredentialIds,
  credProps: (value) => typeof value === "boolean",
};

/** A page's passkey request as the page-world wrapper relayed it: exactly its fields, within WebAuthn's limits. */
export function isPasskeyCreateRequest(value: unknown): value is PasskeyCreateRequest {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => Object.hasOwn(PASSKEY_REQUEST_FIELDS, key)) &&
    Object.entries(PASSKEY_REQUEST_FIELDS).every(([key, check]) => check(value[key]))
  );
}

const PASSKEY_GET_FIELDS: FieldChecks = {
  rpId: isRpId,
  challenge: isChallenge,
  allowCredentials: isCredentialIds,
  userVerification: isOption,
};

/** A page's sign-in request as the page-world wrapper relayed it: exactly its fields, within WebAuthn's limits. */
export function isPasskeyGetRequest(value: unknown): value is PasskeyGetRequest {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => Object.hasOwn(PASSKEY_GET_FIELDS, key)) &&
    Object.entries(PASSKEY_GET_FIELDS).every(([key, check]) => check(value[key]))
  );
}

/**
 * The content script relays a page's `navigator.credentials.create` request. The background
 * takes the frame's origin from the sender the browser reports, never from the request.
 */
export type PasskeyCreateMessage = { target: "background"; passkeyCreate: PasskeyCreateRequest };

/**
 * The content script relays a page's `navigator.credentials.get` request; the origin is the
 * sender's, as for `create`.
 */
export type PasskeyGetMessage = { target: "background"; passkeyGet: PasskeyGetRequest };

export function isPasskeyGetMessage(message: unknown): message is PasskeyGetMessage {
  return (
    isRecord(message) &&
    message.target === "background" &&
    Object.keys(message).length === 2 &&
    isPasskeyGetRequest(message.passkeyGet)
  );
}

/** The prompt's token (`passkey/index.html#<token>`), or: the browser's own `create` or `get` serves it. */
export type PasskeyCreateReply = { token: string } | { native: true };

export function isPasskeyCreateMessage(message: unknown): message is PasskeyCreateMessage {
  return (
    isRecord(message) &&
    message.target === "background" &&
    Object.keys(message).length === 2 &&
    isPasskeyCreateRequest(message.passkeyCreate)
  );
}

export function isPasskeyCreateReply(value: unknown): value is PasskeyCreateReply {
  return isRecord(value) && (value.native === true || isLoginFieldReply(value));
}

/** The page aborted its request (its signal, its timeout): the frame's prompt goes. */
export type PasskeyAbortMessage = { target: "background"; passkeyAbort: true };

export function isPasskeyAbortMessage(message: unknown): message is PasskeyAbortMessage {
  return (
    isRecord(message) &&
    message.target === "background" &&
    message.passkeyAbort === true &&
    Object.keys(message).length === 2
  );
}

/** The background tells the requesting frame's content script how its request ended. */
export type PasskeyResultMessage = {
  target: "content";
  passkeyResult: { token: string; result: PasskeyResult };
};

const CREDENTIAL_FIELDS = [
  "credentialId",
  "clientDataJSON",
  "attestationObject",
  "authenticatorData",
  "publicKey",
];

const PASSKEY_ASSERTION_FIELDS = [
  "credentialId",
  "clientDataJSON",
  "authenticatorData",
  "signature",
];

function isPasskeyAssertion(value: unknown): value is PasskeyAssertion {
  return (
    isRecord(value) &&
    PASSKEY_ASSERTION_FIELDS.every((key) => isString(value[key])) &&
    (value.userHandle === undefined || isString(value.userHandle))
  );
}

function isPasskeyResult(value: unknown): value is PasskeyResult {
  if (!isRecord(value)) return false;
  if (value.native === true) return true;
  if (value.error === "NotAllowedError" || value.error === "InvalidStateError") return true;
  if ("assertion" in value) return isPasskeyAssertion(value.assertion);
  const { credential } = value;
  return (
    isRecord(credential) &&
    CREDENTIAL_FIELDS.every((key) => isString(credential[key])) &&
    Number.isInteger(credential.algorithm) &&
    isListOf(credential.transports, 8, isString)
  );
}

export function isPasskeyResultMessage(message: unknown): message is PasskeyResultMessage {
  if (!isRecord(message) || message.target !== "content" || !isRecord(message.passkeyResult))
    return false;
  const { token, result } = message.passkeyResult;
  return isString(token) && isPasskeyResult(result);
}

/** A passkey request as the prompt shows it: the site and the account, never a key. */
export type PasskeyView = { rpId: string; userName: string; displayName?: string };

/** A passkey a sign-in may use, as the prompt lists it: the account, never a key. */
export type PasskeyAccount = {
  credentialId: string;
  title: string;
  userName?: string;
  displayName?: string;
};

/**
 * What the passkey prompt (an extension page in an iframe) asks the background, by its token:
 * the request to show, the passkey on the user's confirm (`create`, or `sign` with the chosen
 * one for a sign-in), the browser's own `create` or `get`, or a cancel.
 */
export type PasskeyRequest =
  | { type: "offer" | "create" | "native" | "cancel"; token: string }
  | { type: "sign"; token: string; credentialId: string };

/**
 * `gone`: nothing waits for this token (anymore); `exists`: the vault holds one of the page's
 * excluded credentials; `hidden`: nothing saved or signed, the frame's content script didn't see
 * the prompt shown long enough. A sign-in: `signInLocked`, `choose` (its passkeys), `signed`.
 */
export type PasskeyReply =
  | { state: "gone" }
  | { state: "locked"; passkey: PasskeyView }
  | { state: "open"; passkey: PasskeyView }
  | { state: "exists"; passkey: PasskeyView }
  | { state: "hidden" }
  | { state: "created" }
  | { state: "failed" }
  | { state: "signInLocked"; rpId: string }
  | { state: "choose"; rpId: string; accounts: PasskeyAccount[] }
  | { state: "signed" };

const PASSKEY_REQUESTS = new Set<unknown>([
  "offer",
  "create",
  "native",
  "cancel",
] satisfies PasskeyRequest["type"][]);

const isCredentialId = (value: unknown) => isBase64Url(value, MAX_CREDENTIAL_ID_LENGTH);

export function isPasskeyMessage(
  message: unknown,
): message is { target: "background"; passkey: PasskeyRequest } {
  if (!isRecord(message) || message.target !== "background" || !isRecord(message.passkey))
    return false;
  const { passkey } = message;
  if (!isString(passkey.token)) return false;
  if (passkey.type === "sign")
    return Object.keys(passkey).length === 3 && isCredentialId(passkey.credentialId);
  return Object.keys(passkey).length === 2 && PASSKEY_REQUESTS.has(passkey.type);
}

/** The passkey prompt asks the content script that framed it to close it (no data: the page may read it). */
export const PASSKEY_PROMPT_CLOSE = "lutrel:close-passkey-prompt";
