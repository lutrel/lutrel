import type {
  CapturedLogin,
  Credentials,
  DesktopUnlockError,
  FillMessage,
  FramedPage,
  FrameShownMessage,
  HostReply,
  HostRequest,
  LoginFieldReply,
  LoginItem,
  MenuFillOutcome,
  MenuItem,
  MenuReply,
  MenuRequest,
  OriginLogin,
  PasskeyCreateReply,
  PasskeyReply,
  PasskeyRequest,
  PasskeyResultMessage,
  PasskeyView,
  PopupReply,
  PopupRequest,
  SaveOffer,
  SaveOfferView,
  SavePromptMessage,
  SaveReply,
  SaveRequest,
  UnlockedState,
} from "../shared/protocol";
import {
  isFillReply,
  isFrameShownReply,
  isPasskeyCreateRequest,
  isPasskeyGetRequest,
  isUnlockedState,
} from "../shared/protocol";
import type {
  PasskeyCreateRequest,
  PasskeyGetRequest,
  PasskeyResult,
} from "../shared/webauthn-bridge";
import type { Desktop } from "./desktop";
import { type FramedPageSender, type LoginFrame, onCapturedSite } from "./frames";
import { passkeyGetRpId, passkeyRequestRpId } from "./passkey-request";

export const AUTO_LOCK_ALARM = "lutrel-auto-lock";
export const CLIPBOARD_CLEAR_ALARM = "lutrel-clipboard-clear";
const STATE_KEY = "unlocked";
const FRAMES_KEY = "menuFrames";
/** The frames whose menus stay answerable; an older one's menu says `gone` (focus the field again). */
export const MENU_FRAMES_LIMIT = 32;
export const PENDING_LOGIN_ALARM = "lutrel-pending-login";
const PENDING_KEY = "pendingLogin";
/** How long a captured login waits for a save or update (and for an unlock first). */
export const PENDING_LOGIN_MS = 5 * 60_000;
const PASSKEY_KEY = "passkeyRequest";
/** How long a page's passkey request waits for the user: WebAuthn's longest timeout. */
export const PASSKEY_REQUEST_MS = 10 * 60_000;

/** The extension APIs the background uses (`chrome.storage.session`, `chrome.alarms`). */
export type BackgroundApi = {
  session: {
    get(key: string): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
    remove(key: string): Promise<void>;
  };
  alarms: {
    create(name: string, info: { when: number }): Promise<void> | void;
    clear(name: string): Promise<unknown>;
    get(name: string): Promise<unknown>;
  };
  now(): number;
  /** `tabs.sendMessage` to one frame's content script; rejects when the frame has none. */
  sendToFrame(tabId: number, frameId: number, message: unknown): Promise<unknown>;
  /** An unguessable token for a menu frame or a save prompt. */
  randomToken(): string;
  /** The action icon's badge text; "" removes it. */
  setBadge(text: string): Promise<void>;
};

/** Where the vault runs: Chrome's offscreen document, or Firefox's event page itself. */
export type HostLink = {
  /** False once the host is gone (never started, or closed): it starts locked. */
  running(): Promise<boolean>;
  start(): Promise<void>;
  call(request: HostRequest): Promise<HostReply>;
};

type Stored = { unlocked: UnlockedState; lockAt: number };

/**
 * A captured login waiting for a save or update: one at a time, the newest wins. `pageOrigin`: the
 * top page it was captured on, absent when the browser didn't say or the capturing frame is of
 * another site (no in-page prompt then: a page could frame a login form and clickjack the prompt).
 */
type Pending = OriginLogin & {
  token: string;
  tabId: number;
  capturedAt: number;
  pageOrigin?: string;
  /** The save prompt frame the token is bound to: the first that asked with it since it was handed out. */
  promptFrameId?: number;
};

/** What a page asked: a new passkey (`request`, its `create`) or a sign-in (`get`). */
type PasskeyAsk = { request: PasskeyCreateRequest } | { get: PasskeyGetRequest };

/**
 * A page's passkey request waiting for the user: one at a time, the newest wins. The frame and
 * origin are the browser's word for the requesting frame; `excluded`: the vault holds one of its
 * `excludeCredentials` (a cancel then says so, as WebAuthn does).
 */
type PendingPasskey = {
  token: string;
  tabId: number;
  frameId: number;
  origin: string;
  rpId: string;
  requestedAt: number;
  /** The prompt frame the token is bound to: the first that asked with it. */
  promptFrameId?: number;
  excluded?: true;
} & PasskeyAsk;

type PendingCreate = Extract<PendingPasskey, { request: PasskeyCreateRequest }>;
type PendingSignIn = Extract<PendingPasskey, { get: PasskeyGetRequest }>;

type FieldType = "string" | "number";

/** Each field has its `typeof`; one whose type ends in `?` may be absent. */
function hasTypes(value: unknown, types: Record<string, FieldType | `${FieldType}?`>): boolean {
  if (typeof value !== "object" || value === null) return false;
  const fields = value as Record<string, unknown>;
  return Object.entries(types).every(([key, type]) => {
    const optional = type.endsWith("?");
    return (optional && fields[key] === undefined) || typeof fields[key] === type.replace("?", "");
  });
}

const PENDING_PASSKEY_TYPES = {
  token: "string",
  tabId: "number",
  frameId: "number",
  origin: "string",
  rpId: "string",
  requestedAt: "number",
  promptFrameId: "number?",
} as const;

function isPasskeyAsk(v: { request?: unknown; get?: unknown }): boolean {
  if (v.get === undefined) return isPasskeyCreateRequest(v.request);
  return v.request === undefined && isPasskeyGetRequest(v.get);
}

function isPendingPasskey(value: unknown): value is PendingPasskey {
  if (!hasTypes(value, PENDING_PASSKEY_TYPES)) return false;
  const v = value as { request?: unknown; get?: unknown; excluded?: unknown };
  return isPasskeyAsk(v) && (v.excluded === undefined || v.excluded === true);
}

function passkeyView({ rpId, request }: PendingCreate): PasskeyView {
  const displayName = request.userDisplayName;
  return { rpId, userName: request.userName, ...(displayName && { displayName }) };
}

/** A frame that reported a login field; `menuFrameId`: its menu iframe, the first that asked with the token. */
type MenuFrame = LoginFrame & { menuFrameId?: number };

const PENDING_TYPES = {
  token: "string",
  tabId: "number",
  origin: "string",
  username: "string",
  password: "string",
  capturedAt: "number",
  pageOrigin: "string?",
  promptFrameId: "number?",
} as const;

function isPending(value: unknown): value is Pending {
  return hasTypes(value, PENDING_TYPES);
}

function offerView(offer: SaveOffer, pending: Pending): SaveOfferView {
  return { ...offer, host: new URL(pending.origin).host, username: pending.username };
}

/** What of a host's reply the popup gets beside the status; `unlocked` never leaves the background. */
const POPUP_REPLY_FIELDS = [
  "error",
  "biometricPrompt",
  "logins",
  "credentials",
  "totp",
  "saved",
  "secretKeyStored",
  "pendingChanges",
  "removed",
] as const satisfies (keyof PopupReply)[];

function popupReply(reply: HostReply): PopupReply {
  const fields = POPUP_REPLY_FIELDS.filter((key) => reply[key] !== undefined);
  return { status: reply.status, ...Object.fromEntries(fields.map((key) => [key, reply[key]])) };
}

const PENDING_REQUESTS = new Set<PopupRequest["type"]>([
  "pendingLogin",
  "savePending",
  "dismissPending",
]);

type DesktopRequest = Extract<PopupRequest, { type: `desktop${string}` }>;

function isDesktopRequest(request: PopupRequest): request is DesktopRequest {
  return request.type.startsWith("desktop");
}

/** A request that puts a secret on the clipboard: a password or a TOTP code from the host, or a generated password. */
function copiesSecret(request: PopupRequest): boolean {
  if (request.type === "credentials") return request.purpose === "copyPassword";
  if (request.type === "totp") return request.purpose === "copy";
  return request.type === "armClipboardClear";
}

/**
 * What the host answers a popup request with: a lock, an armed clear and the pending login's
 * requests (the background answers those itself) only need the status.
 */
function forHost(request: PopupRequest): HostRequest {
  return request.type === "lock" ||
    request.type === "armClipboardClear" ||
    PENDING_REQUESTS.has(request.type) ||
    isDesktopRequest(request)
    ? { type: "status" }
    : request;
}

/**
 * The menu's view of a login the host listed for the frame. One click fills only a login saved for
 * the frame's exact origin, in a frame of the top page's origin; anything else needs a confirm.
 */
function menuItem(login: LoginItem, frame: LoginFrame): MenuItem {
  return {
    recordId: login.recordId,
    title: login.title,
    ...(login.username && { username: login.username }),
    ...(login.host && { host: login.host }),
    confirm: login.sameOrigin !== true || frame.crossOrigin,
  };
}

function isMenuFrame(value: unknown): value is MenuFrame {
  const v = value as Partial<MenuFrame> | undefined;
  return (
    typeof v?.tabId === "number" &&
    typeof v.frameId === "number" &&
    typeof v.url === "string" &&
    typeof v.origin === "string" &&
    typeof v.crossOrigin === "boolean" &&
    (v.menuFrameId === undefined || typeof v.menuFrameId === "number")
  );
}

function isStored(value: unknown): value is Stored {
  const v = value as Partial<Stored> | undefined;
  return typeof v?.lockAt === "number" && isUnlockedState(v.unlocked);
}

export type Background = ReturnType<typeof createBackground>;

/**
 * The background's state: the unlocked vault lives in the host's memory and, so a host or a
 * background that was stopped can come back unlocked, in `storage.session` (memory only, gone with
 * the browser). Locks `autoLockMs` after the popup was last used, and clears a copied secret from
 * the clipboard `clipboardClearMs` after the copy. `desktop`: the link to the desktop app, which
 * unlocks with its login bundle. See apps/extension/CLAUDE.md.
 */
export function createBackground(
  api: BackgroundApi,
  host: HostLink,
  autoLockMs: number,
  clipboardClearMs: number,
  desktop: Desktop,
) {
  // One at a time: a lock must not interleave with an unlock writing its state.
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  }

  // The host's last report the stored state covers: a report up to it was overtaken by a reply.
  let seenSeq = 0;
  function seen(reply: HostReply) {
    seenSeq = Math.max(seenSeq, reply.seq);
  }

  async function read(): Promise<Stored | null> {
    const { [STATE_KEY]: value } = await api.session.get(STATE_KEY);
    return isStored(value) ? value : null;
  }

  async function store(unlocked: UnlockedState, lockAt: number) {
    await api.session.set({ [STATE_KEY]: { unlocked, lockAt } satisfies Stored });
    await api.alarms.create(AUTO_LOCK_ALARM, { when: lockAt });
  }

  async function forget() {
    await api.session.remove(STATE_KEY);
    await api.alarms.clear(AUTO_LOCK_ALARM);
  }

  async function keep(unlocked: UnlockedState | null) {
    if (unlocked) await store(unlocked, api.now() + autoLockMs);
    else await forget();
  }

  /** A host that starts fresh is locked: it reopens the vault kept in `storage.session`. */
  async function readyHost() {
    if (await host.running()) return;
    await host.start();
    // A new host counts its reports from 1 again.
    seenSeq = 0;
    const stored = await read();
    if (!stored) return;
    const reply = await host.call({ type: "restore", unlocked: stored.unlocked });
    seen(reply);
    if (reply.unlocked) await store(reply.unlocked, stored.lockAt);
    else await forget();
  }

  /**
   * Armed before the password leaves for the popup, so a popup closed mid-copy still gets it
   * cleared. An alarm, not a timer: the popup closes on the click that pastes, the background stops.
   */
  async function armClipboardClear() {
    await api.alarms.create(CLIPBOARD_CLEAR_ALARM, { when: api.now() + clipboardClearMs });
  }

  async function clearClipboard() {
    await api.alarms.clear(CLIPBOARD_CLEAR_ALARM);
    await readyHost();
    seen(await host.call({ type: "clearClipboard" }));
  }

  async function readPending(): Promise<Pending | null> {
    const { [PENDING_KEY]: value } = await api.session.get(PENDING_KEY);
    if (!isPending(value)) return null;
    if (value.capturedAt + PENDING_LOGIN_MS > api.now()) return value;
    await dropPending();
    return null;
  }

  async function dropPending() {
    await api.session.remove(PENDING_KEY);
    await api.alarms.clear(PENDING_LOGIN_ALARM);
    await api.setBadge("");
  }

  async function keepPending(pending: Pending) {
    await api.session.set({ [PENDING_KEY]: pending });
    await api.alarms.create(PENDING_LOGIN_ALARM, { when: pending.capturedAt + PENDING_LOGIN_MS });
    await api.setBadge("1");
  }

  const originLogin = ({ origin, username, password }: Pending): OriginLogin => ({
    origin,
    username,
    password,
  });

  /**
   * The host's offer for the pending login: undefined for a login the vault holds as captured,
   * "locked" when the host turned out locked (its state is forgotten, as for the menu).
   */
  async function offerFor(pending: Pending): Promise<SaveOffer | "locked" | undefined> {
    const reply = await host.call({ type: "saveOffer", login: originLogin(pending) });
    seen(reply);
    if (reply.unlocked) return reply.saveOffer;
    await forget();
    return "locked";
  }

  /** Saves or updates the pending login as offered (`recordId`: the login the user saw to update). */
  async function savePending(pending: Pending, recordId: string | undefined) {
    const reply = await host.call({ type: "saveLogin", login: originLogin(pending), recordId });
    seen(reply);
    // Saving is use of the vault: it restarts the auto-lock.
    await keep(reply.unlocked);
    if (reply.saved) await dropPending();
    return reply;
  }

  async function lock() {
    await forget();
    // A captured login waits through a locked vault until the next unlock, not across a lock.
    await dropPending();
    // As on web, a lock clears a pending copy at once.
    if (await api.alarms.get(CLIPBOARD_CLEAR_ALARM)) await clearClipboard();
    if (await host.running()) seen(await host.call({ type: "lock" }));
  }

  async function lockIfDue() {
    const stored = await read();
    if (stored && stored.lockAt <= api.now()) await lock();
  }

  /**
   * Opens the profile with the login bundle the desktop app sent, as a restore does: the bundle
   * goes from the desktop link to the host and `storage.session`, never to the popup.
   */
  async function unlockThroughDesktop(profileId: string): Promise<DesktopUnlockError | undefined> {
    const result = await desktop.unlock();
    if ("error" in result) return result.error;
    const reply = await host.call({
      type: "restore",
      unlocked: { profileId, bundle: result.bundle },
    });
    seen(reply);
    return reply.unlocked?.profileId === profileId ? undefined : "failed";
  }

  async function handleDesktop(request: DesktopRequest): Promise<Partial<PopupReply>> {
    let desktopError: DesktopUnlockError | undefined;
    if (request.type === "desktopPair") return { desktop: await desktop.pair() };
    if (request.type === "desktopPairCancel") desktop.cancelPairing();
    if (request.type === "desktopForget") await desktop.forget();
    if (request.type === "desktopUnlock")
      desktopError = await unlockThroughDesktop(request.profileId);
    return { desktop: await desktop.status(), ...(desktopError && { desktopError }) };
  }

  async function handlePopup(request: PopupRequest): Promise<PopupReply> {
    return await serial(async () => {
      // A missed alarm (the browser slept) must not leave the vault open.
      await lockIfDue();
      if (request.type === "lock") await lock();
      if (copiesSecret(request)) await armClipboardClear();
      await readyHost();
      const desktopReply = isDesktopRequest(request) ? await handleDesktop(request) : undefined;
      const wasOpen = (await read()) !== null;
      const reply = await host.call(forHost(request));
      seen(reply);
      // After the host: a removal still needs the server session to revoke the Touch ID credential.
      if (request.type === "removeProfile" && wasOpen) await lock();
      // Every popup request is activity: it restarts the auto-lock timer.
      await keep(reply.unlocked);
      if (reply.unlocked && PENDING_REQUESTS.has(request.type))
        return await handlePending(request, popupReply(reply));
      return { ...popupReply(reply), ...desktopReply };
    });
  }

  /** The host's own changes (server session attached or dropped, signed out elsewhere). */
  async function hostChanged(unlocked: UnlockedState | null, seq: number) {
    await serial(async () => {
      // Sent before a reply this background already kept (e.g. the lock that opens a sign-in).
      if (seq <= seenSeq) return;
      seenSeq = seq;
      if (!unlocked) {
        await dropPending();
        return await forget();
      }
      const stored = await read();
      // Locked meanwhile: a late change must not bring the state back.
      if (stored) await store(unlocked, stored.lockAt);
    });
  }

  async function menuFrames(): Promise<[string, MenuFrame][]> {
    const { [FRAMES_KEY]: value } = await api.session.get(FRAMES_KEY);
    if (typeof value !== "object" || value === null) return [];
    return Object.entries(value).filter((entry): entry is [string, MenuFrame] =>
      isMenuFrame(entry[1]),
    );
  }

  /**
   * The frame of a menu token, bound to the first menu iframe that asks with it: a copy of
   * `menu/index.html#<token>` the page frames itself (to fade or cover it) gets nothing.
   */
  async function menuFrameFor(token: string, from: FramedPageSender): Promise<MenuFrame | null> {
    const frames = await menuFrames();
    const frame = frames.find(([known]) => known === token)?.[1];
    if (!frame || frame.tabId !== from.tabId) return null;
    if (frame.menuFrameId === undefined) {
      const bound = { ...frame, menuFrameId: from.frameId };
      const kept = frames.map(([known, entry]) => [known, known === token ? bound : entry]);
      await api.session.set({ [FRAMES_KEY]: Object.fromEntries(kept) });
      return bound;
    }
    return frame.menuFrameId === from.frameId ? frame : null;
  }

  /**
   * Asks the content script that framed a menu or the save prompt whether the page showed it,
   * unobscured, for `MIN_VISIBLE_MS` (see docs/security/threat-model-inputs.md); no answer is no.
   */
  async function frameShown(
    tabId: number,
    frameId: number,
    page: FramedPage,
    pageFrameId: number,
  ): Promise<boolean> {
    const message: FrameShownMessage = {
      target: "content",
      frameShown: { page, frameId: pageFrameId },
    };
    try {
      const reply = await api.sendToFrame(tabId, frameId, message);
      return isFrameShownReply(reply) && reply.shown;
    } catch {
      return false;
    }
  }

  /**
   * A content script reported a login field: the frame (as the browser reported the sender) gets a
   * token its menu iframe asks with. Kept in `storage.session`, so a restarted background knows it.
   */
  async function loginField(frame: LoginFrame): Promise<LoginFieldReply> {
    return await serial(async () => {
      const others = (await menuFrames()).filter(
        ([, known]) => known.tabId !== frame.tabId || known.frameId !== frame.frameId,
      );
      const token = api.randomToken();
      const kept = [...others.slice(-(MENU_FRAMES_LIMIT - 1)), [token, frame] as const];
      await api.session.set({ [FRAMES_KEY]: Object.fromEntries(kept) });
      return { token };
    });
  }

  async function fillFrame(frame: LoginFrame, credentials: Credentials): Promise<MenuFillOutcome> {
    const message: FillMessage = {
      target: "content",
      fill: { ...credentials, origin: frame.origin },
    };
    try {
      const reply = await api.sendToFrame(frame.tabId, frame.frameId, message);
      if (!isFillReply(reply)) return "no_form";
      return reply.filled ? "filled" : reply.reason;
    } catch {
      return "no_script";
    }
  }

  /**
   * The inline menu's requests, from a menu iframe in tab `tabId`. The logins are the host's for
   * the frame's URL as the browser reported it; they go to the menu only, never to a content script.
   * Listing doesn't restart the auto-lock (a focused field isn't use of the vault); a fill does.
   */
  async function handleMenu(request: MenuRequest, from: FramedPageSender): Promise<MenuReply> {
    return await serial(async () => {
      const frame = await menuFrameFor(request.token, from);
      if (!frame) return { state: "gone" };
      await lockIfDue();
      // Locked: no need to start a host just to hear it.
      if (!(await read())) return { state: "locked" };
      await readyHost();
      const listed = await host.call({ type: "logins", query: "", pageUrl: frame.url });
      seen(listed);
      if (!listed.unlocked) {
        await forget();
        return { state: "locked" };
      }
      const logins = (listed.logins?.suggested ?? []).map((login) => menuItem(login, frame));
      if (request.type === "logins") {
        const page = { host: new URL(frame.url).hostname, crossOrigin: frame.crossOrigin };
        return { state: "open", page, logins };
      }
      return await menuFill(request, logins, frame, from);
    });
  }

  /** A fill from the menu: only a login it listed, confirmed if it asks for that, in a shown menu. */
  async function menuFill(
    request: Extract<MenuRequest, { type: "fill" }>,
    logins: MenuItem[],
    frame: MenuFrame,
    from: FramedPageSender,
  ): Promise<MenuReply> {
    const login = logins.find((item) => item.recordId === request.recordId);
    if (!login) return { state: "fill", outcome: "not_listed" };
    if (login.confirm && !request.confirmed) return { state: "fill", outcome: "confirm" };
    if (!(await frameShown(frame.tabId, frame.frameId, "menu", from.frameId)))
      return { state: "fill", outcome: "hidden" };
    const reply = await host.call({
      type: "credentials",
      recordId: login.recordId,
      purpose: "fill",
    });
    seen(reply);
    await keep(reply.unlocked);
    if (!reply.credentials) return { state: "fill", outcome: "not_listed" };
    return { state: "fill", outcome: await fillFrame(frame, reply.credentials) };
  }

  /** The popup's requests about the pending login, once the vault is open. */
  async function handlePending(request: PopupRequest, reply: PopupReply): Promise<PopupReply> {
    const pending = await readPending();
    if (!pending) return request.type === "savePending" ? { ...reply, saved: false } : reply;
    if (request.type === "dismissPending") {
      await dropPending();
      return reply;
    }
    if (request.type === "savePending")
      return popupReply(await savePending(pending, request.recordId));
    const offer = await offerFor(pending);
    if (offer === "locked") return { ...reply, status: { ...reply.status, unlocked: false } };
    if (!offer) {
      // The vault holds it as captured already: nothing left to offer.
      await dropPending();
      return reply;
    }
    return { ...reply, pendingLogin: offerView(offer, pending) };
  }

  /**
   * A content script saw a login form submitted in `frame`. The login waits in `storage.session`
   * (the newest replaces an older one) for `pendingLoginMs`; the badge shows it. Unlocked, it waits
   * only if the vault doesn't hold it as captured, and the tab's top frame opens the save prompt.
   */
  async function captured(frame: LoginFrame, login: CapturedLogin) {
    await serial(async () => {
      await lockIfDue();
      const pending: Pending = {
        ...login,
        origin: frame.origin,
        tabId: frame.tabId,
        token: api.randomToken(),
        capturedAt: api.now(),
        ...(frame.topOrigin &&
          onCapturedSite(frame.origin, frame.topOrigin) && { pageOrigin: frame.topOrigin }),
      };
      // Locked: no host to ask; the popup offers it after the unlock.
      if (!(await read())) return await keepPending(pending);
      await readyHost();
      const offer = await offerFor(pending);
      if (!offer) return;
      await keepPending(pending);
      if (offer === "locked" || !pending.pageOrigin) return;
      // No token: the top frame may already show another site, so it asks (`savePromptCheck`).
      const message: SavePromptMessage = { target: "content", savePrompt: true };
      await api.sendToFrame(frame.tabId, 0, message).catch(() => undefined);
    });
  }

  /**
   * The top frame of a page asks, once on load or when told, whether a save prompt waits for its
   * tab: a sign-in usually navigates. Only a page on the site of both the captured frame and its top
   * page (`onCapturedSite`) gets the token: two covering steps would reach a sibling host. Locked, it gets nothing (the popup offers the login after the unlock).
   */
  async function savePromptCheck(frame: LoginFrame): Promise<{ token: string } | undefined> {
    if (frame.frameId !== 0) return undefined;
    return await serial(async () => {
      const pending = await readPending();
      if (!pending || pending.tabId !== frame.tabId) return undefined;
      if (!onCapturedSite(pending.pageOrigin, frame.origin)) return undefined;
      if (!onCapturedSite(pending.origin, frame.origin)) return undefined;
      await lockIfDue();
      if (!(await read())) return undefined;
      await readyHost();
      const offer = await offerFor(pending);
      if (offer === "locked") return undefined;
      if (!offer) {
        await dropPending();
        return undefined;
      }
      // This page frames a new prompt: the token binds to the first prompt frame that asks again.
      if (pending.promptFrameId !== undefined) {
        const { promptFrameId: _, ...unbound } = pending;
        await api.session.set({ [PENDING_KEY]: unbound });
      }
      return { token: pending.token };
    });
  }

  /**
   * The save prompt's requests, from a save prompt iframe (`from`). The token binds to the first
   * prompt frame that asks with it; a save counts only once the top frame saw the prompt shown.
   */
  async function handleSave(request: SaveRequest, from: FramedPageSender): Promise<SaveReply> {
    return await serial(async () => {
      const pending = await bindPrompt(await readPending(), PENDING_KEY, request.token, from);
      if (!pending) return { state: "gone" };
      if (request.type === "dismiss") {
        await dropPending();
        return { state: "gone" };
      }
      await lockIfDue();
      if (!(await read())) return { state: "locked" };
      await readyHost();
      if (request.type === "save") {
        if (!(await frameShown(pending.tabId, 0, "save", from.frameId))) return { state: "hidden" };
        const reply = await savePending(pending, request.recordId);
        return { state: reply.saved ? "saved" : "failed" };
      }
      return await saveOfferReply(pending);
    });
  }

  async function saveOfferReply(pending: Pending): Promise<SaveReply> {
    const offer = await offerFor(pending);
    if (offer === "locked") return { state: "locked" };
    if (offer) return { state: "open", offer: offerView(offer, pending) };
    await dropPending();
    return { state: "gone" };
  }

  /**
   * The pending request of `token` in tab `from.tabId`, bound to the first prompt frame that asks
   * with it (kept under `key`); null for another token, tab or prompt frame.
   */
  async function bindPrompt<T extends { token: string; tabId: number; promptFrameId?: number }>(
    pending: T | null,
    key: string,
    token: string,
    from: FramedPageSender,
  ): Promise<T | null> {
    if (!pending || pending.token !== token || pending.tabId !== from.tabId) return null;
    if (pending.promptFrameId === undefined) {
      const bound = { ...pending, promptFrameId: from.frameId };
      await api.session.set({ [key]: bound });
      return bound;
    }
    return pending.promptFrameId === from.frameId ? pending : null;
  }

  async function readPasskey(): Promise<PendingPasskey | null> {
    const { [PASSKEY_KEY]: value } = await api.session.get(PASSKEY_KEY);
    if (!isPendingPasskey(value)) return null;
    if (value.requestedAt + PASSKEY_REQUEST_MS > api.now()) return value;
    await api.session.remove(PASSKEY_KEY);
    return null;
  }

  /** Ends the request: the frame's content script closes the prompt and settles the page's call. */
  async function endPasskey(pending: PendingPasskey, result: PasskeyResult) {
    await api.session.remove(PASSKEY_KEY);
    const message: PasskeyResultMessage = {
      target: "content",
      passkeyResult: { token: pending.token, result },
    };
    await api.sendToFrame(pending.tabId, pending.frameId, message).catch(() => undefined);
  }

  /** Keeps the frame's request for the prompt's token, locked or not, in place of any older one. */
  async function pendPasskey(
    frame: LoginFrame,
    rpId: string,
    ask: PasskeyAsk,
  ): Promise<PasskeyCreateReply> {
    return await serial(async () => {
      const older = await readPasskey();
      // A browser runs one request at a time too: the older one is cancelled.
      if (older) await endPasskey(older, { error: "NotAllowedError" });
      const pending: PendingPasskey = {
        token: api.randomToken(),
        tabId: frame.tabId,
        frameId: frame.frameId,
        origin: frame.origin,
        rpId,
        requestedAt: api.now(),
        ...ask,
      };
      await api.session.set({ [PASSKEY_KEY]: pending });
      return { token: pending.token };
    });
  }

  /**
   * A page asked for a passkey in `frame` (as the browser reported the sender). One the provider
   * serves waits in `storage.session` for the prompt's token, locked or not; anything else goes
   * to the browser's own `create` (`passkeyRequestRpId`).
   */
  async function passkeyCreate(
    frame: LoginFrame,
    request: PasskeyCreateRequest,
  ): Promise<PasskeyCreateReply> {
    const rpId = passkeyRequestRpId(request, frame);
    if (!rpId) return { native: true };
    return await pendPasskey(frame, rpId, { request });
  }

  /**
   * A page's sign-in (`navigator.credentials.get`) in `frame`: waits for the prompt as a
   * `create` does; a cross-origin frame or an rpId the frame may not use goes to the browser.
   */
  async function passkeyGet(
    frame: LoginFrame,
    request: PasskeyGetRequest,
  ): Promise<PasskeyCreateReply> {
    const rpId = passkeyGetRpId(request, frame);
    if (!rpId) return { native: true };
    return await pendPasskey(frame, rpId, { get: request });
  }

  /**
   * A sign-in's prompt requests, from the prompt frame its token is bound to: the vault's passkeys
   * for the rpId (none: the browser's own `get`), then the chosen one's assertion.
   */
  async function signIn(
    request: PasskeyRequest,
    pending: PendingSignIn,
    from: FramedPageSender,
  ): Promise<PasskeyReply> {
    const { rpId } = pending;
    await lockIfDue();
    // Locked: the prompt says to unlock from the toolbar; no host starts to tell.
    if (!(await read())) return { state: "signInLocked", rpId };
    await readyHost();
    if (request.type === "offer") return await signInOffer(pending);
    if (request.type !== "sign") return { state: "gone" };
    if (!(await frameShown(pending.tabId, pending.frameId, "passkey", from.frameId)))
      return { state: "hidden" };
    const reply = await host.call({
      type: "signPasskey",
      request: pending.get,
      rpId,
      origin: pending.origin,
      credentialId: request.credentialId,
    });
    seen(reply);
    // Signing in with a passkey is use of the vault: it restarts the auto-lock.
    await keep(reply.unlocked);
    if (!reply.unlocked) return { state: "signInLocked", rpId };
    if (!reply.assertion) return { state: "failed" };
    await endPasskey(pending, { assertion: reply.assertion });
    return { state: "signed" };
  }

  /** The vault's passkeys for the sign-in; none: the browser's own `get` takes it. */
  async function signInOffer(pending: PendingSignIn): Promise<PasskeyReply> {
    const { rpId } = pending;
    const reply = await host.call({
      type: "passkeyAccounts",
      rpId,
      allowCredentials: pending.get.allowCredentials,
    });
    seen(reply);
    if (!reply.unlocked) {
      await forget();
      return { state: "signInLocked", rpId };
    }
    const accounts = reply.passkeyAccounts ?? [];
    if (accounts.length > 0) return { state: "choose", rpId, accounts };
    await endPasskey(pending, { native: true });
    return { state: "gone" };
  }

  /** The prompt's answer when the vault holds one of the request's excluded credentials. */
  async function passkeyExists(pending: PendingCreate): Promise<PasskeyReply> {
    await api.session.set({ [PASSKEY_KEY]: { ...pending, excluded: true } });
    return { state: "exists", passkey: passkeyView(pending) };
  }

  /** The offer for a new passkey: open, or `exists` when the vault holds an excluded one. */
  async function createOffer(pending: PendingCreate): Promise<PasskeyReply> {
    const reply = await host.call({
      type: "passkeyOffer",
      rpId: pending.rpId,
      excludeCredentials: pending.request.excludeCredentials,
    });
    seen(reply);
    if (!reply.unlocked) {
      await forget();
      return { state: "locked", passkey: passkeyView(pending) };
    }
    return reply.passkeyExists
      ? await passkeyExists(pending)
      : { state: "open", passkey: passkeyView(pending) };
  }

  /** The page aborted its request (signal or timeout): it ends without an answer to the page. */
  async function passkeyAbort(frame: LoginFrame) {
    await serial(async () => {
      const pending = await readPasskey();
      if (pending?.tabId === frame.tabId && pending.frameId === frame.frameId)
        await api.session.remove(PASSKEY_KEY);
    });
  }

  /** A new passkey's prompt requests: the offer, then the passkey on the user's confirm. */
  async function createFor(
    request: PasskeyRequest,
    pending: PendingCreate,
    from: FramedPageSender,
  ): Promise<PasskeyReply> {
    const passkey = passkeyView(pending);
    if (request.type === "sign") return { state: "gone" };
    await lockIfDue();
    // Locked: the prompt says to unlock from the toolbar; no host starts to tell.
    if (!(await read())) return { state: "locked", passkey };
    await readyHost();
    if (request.type === "offer") return await createOffer(pending);
    if (!(await frameShown(pending.tabId, pending.frameId, "passkey", from.frameId)))
      return { state: "hidden" };
    const reply = await host.call({
      type: "createPasskey",
      request: pending.request,
      rpId: pending.rpId,
      origin: pending.origin,
    });
    seen(reply);
    // Saving a passkey is use of the vault: it restarts the auto-lock.
    await keep(reply.unlocked);
    if (!reply.unlocked) return { state: "locked", passkey };
    if (reply.passkeyExists) return await passkeyExists(pending);
    if (!reply.passkey) return { state: "failed" };
    await endPasskey(pending, { credential: reply.passkey });
    return { state: "created" };
  }

  /**
   * The passkey prompt's requests, from a prompt iframe (`from`). The token binds to the first
   * prompt frame that asks with it; a passkey is made or signs only once the requesting frame's
   * content script saw the prompt shown (see Inline menu, Clickjacking in apps/extension/CLAUDE.md).
   */
  async function handlePasskey(
    request: PasskeyRequest,
    from: FramedPageSender,
  ): Promise<PasskeyReply> {
    return await serial(async () => {
      const pending = await bindPrompt(await readPasskey(), PASSKEY_KEY, request.token, from);
      if (!pending) return { state: "gone" };
      if (request.type === "native") {
        await endPasskey(pending, { native: true });
        return { state: "gone" };
      }
      if (request.type === "cancel") {
        await endPasskey(pending, {
          error: pending.excluded ? "InvalidStateError" : "NotAllowedError",
        });
        return { state: "gone" };
      }
      if ("get" in pending) return await signIn(request, pending, from);
      return await createFor(request, pending, from);
    });
  }

  async function alarm(name: string) {
    if (name === CLIPBOARD_CLEAR_ALARM) return await serial(clearClipboard);
    if (name === PENDING_LOGIN_ALARM) return await serial(async () => void (await readPending()));
    if (name !== AUTO_LOCK_ALARM) return;
    await serial(async () => {
      const stored = await read();
      if (!stored || stored.lockAt <= api.now()) await lock();
    });
  }

  /**
   * A browser start: `storage.session` is empty already; nothing of a previous run stays. Chrome
   * can keep alarms across a restart: a copy still pending is cleared now, as a lock would.
   */
  async function startup() {
    await serial(async () => {
      await forget();
      await dropPending();
      await api.session.remove(PASSKEY_KEY);
      if (await api.alarms.get(CLIPBOARD_CLEAR_ALARM)) await clearClipboard();
    });
  }

  return {
    handlePopup,
    hostChanged,
    alarm,
    startup,
    loginField,
    handleMenu,
    captured,
    savePromptCheck,
    handleSave,
    passkeyCreate,
    passkeyGet,
    passkeyAbort,
    handlePasskey,
  };
}
