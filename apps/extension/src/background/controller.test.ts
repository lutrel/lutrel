import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  FillReply,
  HostReply,
  HostRequest,
  LoginItem,
  SaveOffer,
  UnlockedState,
  VaultStatus,
} from "../shared/protocol";
import { isFrameShownMessage } from "../shared/protocol";
import type {
  PasskeyAssertion,
  PasskeyCreateRequest,
  PasskeyCredential,
  PasskeyGetRequest,
} from "../shared/webauthn-bridge";
import {
  AUTO_LOCK_ALARM,
  type BackgroundApi,
  CLIPBOARD_CLEAR_ALARM,
  createBackground,
  type HostLink,
  MENU_FRAMES_LIMIT,
  PASSKEY_REQUEST_MS,
  PENDING_LOGIN_ALARM,
  PENDING_LOGIN_MS,
} from "./controller";
import type { Desktop, DesktopUnlockResult } from "./desktop";
import type { LoginFrame } from "./frames";

const AUTO_LOCK_MS = 15 * 60_000;
const CLIPBOARD_CLEAR_MS = 30_000;
const UNLOCKED: UnlockedState = {
  profileId: "p1",
  bundle: {
    accountKeyB64: "a2V5",
    server: { sessionId: "s1", authKeyB64: "YQ==", authSaltB64: "cw==" },
  },
};
/** The host's logins for any page: one saved for its exact origin, one for a domain above it. */
const PAGE_LOGINS: LoginItem[] = [
  {
    recordId: "exact",
    title: "Mail",
    username: "me",
    host: "mail.example.com",
    fitsPage: true,
    sameOrigin: true,
    hasTotp: true,
  },
  { recordId: "cover", title: "Example", host: "example.com", fitsPage: true, sameOrigin: false },
];
const locked: VaultStatus = { unlocked: false, activeProfileId: "p1", profiles: [] };
const PASSKEY_CREDENTIAL: PasskeyCredential = {
  credentialId: "AQID",
  clientDataJSON: "e30",
  attestationObject: "oA",
  authenticatorData: "AAAA",
  publicKey: "BAUG",
  algorithm: -7,
  transports: ["internal"],
};
const PASSKEY_ASSERTION: PasskeyAssertion = {
  credentialId: "q0VTn8kq3vL0Yb2dE5xwRg",
  clientDataJSON: "e30",
  authenticatorData: "AAAA",
  signature: "MEQ",
  userHandle: "AQ",
};
const PASSKEY_ACCOUNT = {
  credentialId: "q0VTn8kq3vL0Yb2dE5xwRg",
  title: "Example",
  userName: "alice",
};
const open: VaultStatus = { unlocked: true, mode: "online", activeProfileId: "p1", profiles: [] };

function fakeApi() {
  const session = new Map<string, unknown>();
  const alarms = new Map<string, number>();
  const clock = { now: 1_000 };
  const sent: { tabId: number; frameId: number; message: unknown }[] = [];
  const badge = { text: "" };
  const frames = { reply: { filled: true } as FillReply | Error, shown: true as boolean | Error };
  /** The content scripts asked whether they showed a menu or the save prompt long enough. */
  const asked: { tabId: number; frameId: number; message: unknown }[] = [];
  let tokens = 0;
  const api: BackgroundApi = {
    session: {
      get: async (key) => (session.has(key) ? { [key]: structuredClone(session.get(key)) } : {}),
      set: async (items) => {
        for (const [k, v] of Object.entries(items)) session.set(k, structuredClone(v));
      },
      remove: async (key) => {
        session.delete(key);
      },
    },
    alarms: {
      create: (name, { when }) => {
        alarms.set(name, when);
      },
      clear: async (name) => alarms.delete(name),
      get: async (name) =>
        alarms.has(name) ? { name, scheduledTime: alarms.get(name) } : undefined,
    },
    now: () => clock.now,
    sendToFrame: async (tabId, frameId, message) => {
      if (isFrameShownMessage(message)) {
        asked.push({ tabId, frameId, message });
        if (frames.shown instanceof Error) throw frames.shown;
        return { shown: frames.shown };
      }
      sent.push({ tabId, frameId, message });
      if (frames.reply instanceof Error) throw frames.reply;
      return frames.reply;
    },
    randomToken: () => `token-${++tokens}`,
    setBadge: async (text) => {
      badge.text = text;
    },
  };
  return { api, session, alarms, clock, sent, asked, frames, badge };
}

/** A host whose vault opens with "right" and stays open until locked; restarts locked. */
function fakeHost() {
  const state = {
    running: false,
    unlocked: null as UnlockedState | null,
    seq: 0,
    offer: { kind: "save" } as SaveOffer | undefined,
    saves: true,
    passkeyExists: false,
    passkeyAccounts: [PASSKEY_ACCOUNT],
  };
  const calls: HostRequest[] = [];
  const reply = (error?: HostReply["error"]): HostReply => ({
    status: state.unlocked ? open : locked,
    unlocked: state.unlocked,
    seq: state.seq,
    ...(error && { error }),
  });
  const openWith = (request: { password: string }) => {
    if (request.password !== "right") return reply("failed");
    state.unlocked = UNLOCKED;
    return reply();
  };
  // The requests this fake answers beyond its status; any other gets the status only.
  const answers: {
    [T in HostRequest["type"]]?: (request: Extract<HostRequest, { type: T }>) => HostReply;
  } = {
    unlock: openWith,
    signIn: openWith,
    restore: (request) => {
      state.unlocked = request.unlocked;
      return reply();
    },
    lock: () => {
      state.unlocked = null;
      return reply();
    },
    logins: (request) => ({
      ...reply(),
      logins: {
        suggested: request.pageUrl && state.unlocked ? PAGE_LOGINS : [],
        results: [{ recordId: "r1", title: "Mail" }],
      },
    }),
    credentials: () => ({ ...reply(), credentials: { username: "me", password: "pw" } }),
    totp: () => ({ ...reply(), totp: { code: "123456", expiresIn: 12 } }),
    saveOffer: () => ({
      ...reply(),
      ...(state.unlocked && state.offer && { saveOffer: state.offer }),
    }),
    saveLogin: () => ({ ...reply(), saved: state.unlocked !== null && state.saves }),
    passkeyOffer: () => ({
      ...reply(),
      ...(state.passkeyExists && { passkeyExists: true as const }),
    }),
    createPasskey: () => {
      if (!state.unlocked) return reply();
      if (state.passkeyExists) return { ...reply(), passkeyExists: true };
      return { ...reply(), passkey: PASSKEY_CREDENTIAL };
    },
    passkeyAccounts: () => ({
      ...reply(),
      ...(state.unlocked && { passkeyAccounts: state.passkeyAccounts }),
    }),
    signPasskey: (request) => {
      if (!state.unlocked || request.credentialId !== PASSKEY_ACCOUNT.credentialId) return reply();
      return { ...reply(), assertion: PASSKEY_ASSERTION };
    },
    removeProfile: () => {
      state.unlocked = null;
      return { ...reply(), removed: true };
    },
    biometricPrompt: () => ({
      ...reply(),
      biometricPrompt: { credentialId: "Y3JlZA==", prfSalt: "c2FsdA==" },
    }),
    biometricUnlock: (request) => {
      if (request.prfOutput !== "cHJm") return reply("failed");
      state.unlocked = { profileId: request.profileId, bundle: { accountKeyB64: "a2V5" } };
      return reply();
    },
  };
  const link: HostLink = {
    running: async () => state.running,
    start: async () => {
      state.running = true;
      state.unlocked = null;
      state.seq = 0;
    },
    call: async (request) => {
      calls.push(request);
      const answer = answers[request.type] as ((request: HostRequest) => HostReply) | undefined;
      return answer ? answer(request) : reply();
    },
  };
  return { link, state, calls };
}

/** The desktop app link, paired; `result`: what its next unlock gives. */
function fakeDesktop() {
  const state = {
    paired: true,
    result: { bundle: UNLOCKED.bundle } as DesktopUnlockResult,
  };
  const link: Desktop = {
    status: async () => ({ available: true, paired: state.paired }),
    pair: async () => ({ available: true, paired: false, code: "123456" }),
    cancelPairing: () => {},
    unlock: async () => state.result,
    forget: async () => {
      state.paired = false;
    },
  };
  return { link, state };
}

let env: ReturnType<typeof fakeApi>;
let host: ReturnType<typeof fakeHost>;
let desktop: ReturnType<typeof fakeDesktop>;
let background: ReturnType<typeof createBackground>;

beforeEach(() => {
  env = fakeApi();
  host = fakeHost();
  desktop = fakeDesktop();
  background = createBackground(env.api, host.link, AUTO_LOCK_MS, CLIPBOARD_CLEAR_MS, desktop.link);
});

/** The menu or save prompt iframe a request comes from: its tab, and its own frame. */
const PAGE_FRAME_ID = 9;
const from = (tabId: number, frameId = PAGE_FRAME_ID) => ({ tabId, frameId });

const unlock = (password = "right") =>
  background.handlePopup({ type: "unlock", profileId: "p1", password });

describe("background", () => {
  it("keeps the unlocked state in storage.session and arms the auto-lock, never handing it to the popup", async () => {
    const reply = await unlock();

    expect(reply).toEqual({ status: open });
    expect(env.session.get("unlocked")).toEqual({
      unlocked: UNLOCKED,
      lockAt: 1_000 + AUTO_LOCK_MS,
    });
    expect(env.alarms.get(AUTO_LOCK_ALARM)).toBe(1_000 + AUTO_LOCK_MS);
  });

  it("passes the biometric prompt's inputs to the popup and keeps a biometric unlock like any other", async () => {
    expect(await background.handlePopup({ type: "biometricPrompt", profileId: "p1" })).toEqual({
      status: locked,
      biometricPrompt: { credentialId: "Y3JlZA==", prfSalt: "c2FsdA==" },
    });

    const reply = await background.handlePopup({
      type: "biometricUnlock",
      profileId: "p1",
      prfOutput: "cHJm",
    });

    expect(reply).toEqual({ status: open });
    expect(host.calls.at(-1)).toEqual({
      type: "biometricUnlock",
      profileId: "p1",
      prfOutput: "cHJm",
    });
    expect(env.session.get("unlocked")).toEqual({
      unlocked: { profileId: "p1", bundle: { accountKeyB64: "a2V5" } },
      lockAt: 1_000 + AUTO_LOCK_MS,
    });
  });

  it("stores nothing for a failed unlock and passes the error on", async () => {
    expect(await unlock("wrong")).toEqual({ status: locked, error: "failed" });
    expect(env.session.size).toBe(0);
    expect(env.alarms.size).toBe(0);
  });

  it("reopens the vault in a host that was stopped (offscreen closed, event page unloaded)", async () => {
    await unlock();
    host.state.running = false;
    host.state.unlocked = null;

    const reply = await background.handlePopup({ type: "status" });

    expect(host.calls.at(-2)).toEqual({ type: "restore", unlocked: UNLOCKED });
    expect(reply.status.unlocked).toBe(true);
  });

  it("survives the background being stopped: a new one reads the state back", async () => {
    await unlock();
    host.state.running = false;
    host.state.unlocked = null;
    const restarted = createBackground(
      env.api,
      host.link,
      AUTO_LOCK_MS,
      CLIPBOARD_CLEAR_MS,
      desktop.link,
    );

    expect((await restarted.handlePopup({ type: "status" })).status.unlocked).toBe(true);
  });

  it("forgets a state the host can't reopen", async () => {
    await unlock();
    host.state.running = false;
    const link: HostLink = {
      ...host.link,
      call: async (request) =>
        request.type === "restore"
          ? { status: locked, unlocked: null, seq: 0 }
          : await host.link.call(request),
    };
    const reply = await createBackground(
      env.api,
      link,
      AUTO_LOCK_MS,
      CLIPBOARD_CLEAR_MS,
      desktop.link,
    ).handlePopup({
      type: "status",
    });

    expect(reply.status.unlocked).toBe(false);
    expect(env.session.size).toBe(0);
  });

  it("locks when the auto-lock alarm fires", async () => {
    await unlock();
    env.clock.now += AUTO_LOCK_MS;

    await background.alarm(AUTO_LOCK_ALARM);

    expect(host.state.unlocked).toBeNull();
    expect(env.session.size).toBe(0);
    expect(env.alarms.size).toBe(0);
  });

  it("restarts the timer on popup use, so an earlier alarm doesn't lock", async () => {
    await unlock();
    env.clock.now += AUTO_LOCK_MS - 1;
    await background.handlePopup({ type: "status" });

    await background.alarm(AUTO_LOCK_ALARM);

    expect(host.state.unlocked).toEqual(UNLOCKED);
    expect(env.alarms.get(AUTO_LOCK_ALARM)).toBe(env.clock.now + AUTO_LOCK_MS);
  });

  it("locks before answering when the alarm was missed", async () => {
    await unlock();
    env.clock.now += AUTO_LOCK_MS + 1;

    const reply = await background.handlePopup({ type: "status" });

    expect(reply.status.unlocked).toBe(false);
    expect(host.calls).toContainEqual({ type: "lock" });
  });

  it("ignores other alarms", async () => {
    await unlock();
    env.clock.now += AUTO_LOCK_MS;
    await background.alarm("something-else");
    expect(host.state.unlocked).toEqual(UNLOCKED);
  });

  it("locks on request", async () => {
    await unlock();
    const reply = await background.handlePopup({ type: "lock" });

    expect(reply.status.unlocked).toBe(false);
    expect(env.session.size).toBe(0);
  });

  it("forgets everything of a previous browser run on startup", async () => {
    await unlock();
    await background.startup();
    expect(env.session.size).toBe(0);
    expect(env.alarms.size).toBe(0);
  });

  it("takes the host's own changes without extending the timer, and drops them once locked", async () => {
    await unlock();
    const offline = { ...UNLOCKED, bundle: { accountKeyB64: UNLOCKED.bundle.accountKeyB64 } };
    env.clock.now += 60_000;

    await background.hostChanged(offline, 1);
    expect(env.session.get("unlocked")).toEqual({
      unlocked: offline,
      lockAt: 1_000 + AUTO_LOCK_MS,
    });

    await background.hostChanged(null, 2);
    expect(env.session.size).toBe(0);
    await background.hostChanged(UNLOCKED, 3);
    expect(env.session.size).toBe(0);
  });

  it("drops a host report the reply of a sign-in it queued behind already covers", async () => {
    await unlock();
    const reports: Promise<void>[] = [];
    // Unlocking another profile: the host locks the open one first and reports it mid-request.
    const switching: HostLink = {
      ...host.link,
      call: async (request) => {
        if (request.type !== "unlock") return await host.link.call(request);
        host.state.seq += 1;
        host.state.unlocked = null;
        reports.push(background.hostChanged(null, host.state.seq));
        const other = { ...UNLOCKED, profileId: "p2" };
        await host.link.call(request);
        host.state.unlocked = other;
        host.state.seq += 1;
        reports.push(background.hostChanged(other, host.state.seq));
        return { status: open, unlocked: other, seq: host.state.seq - 1 };
      },
    };
    background = createBackground(
      env.api,
      switching,
      AUTO_LOCK_MS,
      CLIPBOARD_CLEAR_MS,
      desktop.link,
    );

    await background.handlePopup({ type: "unlock", profileId: "p2", password: "right" });
    await Promise.all(reports);

    expect(env.session.get("unlocked")).toMatchObject({ unlocked: { profileId: "p2" } });
    expect(env.alarms.get(AUTO_LOCK_ALARM)).toBe(1_000 + AUTO_LOCK_MS);
  });

  it("ignores a host report older than the last one it took", async () => {
    await unlock();
    const offline = { ...UNLOCKED, bundle: { accountKeyB64: UNLOCKED.bundle.accountKeyB64 } };
    await background.hostChanged(offline, 2);
    await background.hostChanged(null, 1);
    expect(env.session.get("unlocked")).toMatchObject({ unlocked: offline });
  });

  it("runs requests one at a time", async () => {
    const order: string[] = [];
    const slow: HostLink = {
      ...host.link,
      call: async (request) => {
        order.push(`start ${request.type}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(`end ${request.type}`);
        return await host.link.call(request);
      },
    };
    const serial = createBackground(env.api, slow, AUTO_LOCK_MS, CLIPBOARD_CLEAR_MS, desktop.link);
    await Promise.all([
      serial.handlePopup({ type: "unlock", profileId: "p1", password: "right" }),
      serial.handlePopup({ type: "status" }),
    ]);
    expect(order).toEqual(["start unlock", "end unlock", "start status", "end status"]);
  });

  it("does not start a host just to lock it on the alarm", async () => {
    const start = vi.spyOn(host.link, "start");
    await background.alarm(AUTO_LOCK_ALARM);
    expect(start).not.toHaveBeenCalled();
  });
});

const copyPassword = () =>
  background.handlePopup({ type: "credentials", recordId: "r1", purpose: "copyPassword" });

describe("logins and the clipboard", () => {
  it("passes the host's logins and credentials on, never the unlocked state", async () => {
    await unlock();
    expect(await background.handlePopup({ type: "logins", query: "" })).toEqual({
      status: open,
      logins: { suggested: [], results: [{ recordId: "r1", title: "Mail" }] },
    });
    expect(
      await background.handlePopup({ type: "credentials", recordId: "r1", purpose: "fill" }),
    ).toEqual({
      status: open,
      credentials: { username: "me", password: "pw" },
    });
  });

  it("arms the clipboard clear before it hands out a password to copy", async () => {
    await unlock();
    const armed: boolean[] = [];
    const watching: HostLink = {
      ...host.link,
      call: async (request) => {
        if (request.type === "credentials") armed.push(env.alarms.has(CLIPBOARD_CLEAR_ALARM));
        return await host.link.call(request);
      },
    };
    background = createBackground(
      env.api,
      watching,
      AUTO_LOCK_MS,
      CLIPBOARD_CLEAR_MS,
      desktop.link,
    );

    await background.handlePopup({ type: "credentials", recordId: "r1", purpose: "copyPassword" });

    expect(armed).toEqual([true]);
    expect(env.alarms.get(CLIPBOARD_CLEAR_ALARM)).toBe(1_000 + CLIPBOARD_CLEAR_MS);
  });

  it("arms no clear for a fill or a username copy", async () => {
    await unlock();
    await background.handlePopup({ type: "credentials", recordId: "r1", purpose: "fill" });
    await background.handlePopup({ type: "credentials", recordId: "r1", purpose: "copyUsername" });
    await background.handlePopup({ type: "totp", recordId: "r1", purpose: "fill" });
    expect(env.alarms.has(CLIPBOARD_CLEAR_ALARM)).toBe(false);
  });

  it("arms the clipboard clear before it hands out a TOTP code to copy", async () => {
    await unlock();
    const armed: boolean[] = [];
    const watching: HostLink = {
      ...host.link,
      call: async (request) => {
        if (request.type === "totp") armed.push(env.alarms.has(CLIPBOARD_CLEAR_ALARM));
        return await host.link.call(request);
      },
    };
    background = createBackground(
      env.api,
      watching,
      AUTO_LOCK_MS,
      CLIPBOARD_CLEAR_MS,
      desktop.link,
    );

    expect(await background.handlePopup({ type: "totp", recordId: "r1", purpose: "copy" })).toEqual(
      { status: open, totp: { code: "123456", expiresIn: 12 } },
    );
    expect(armed).toEqual([true]);
    expect(env.alarms.get(CLIPBOARD_CLEAR_ALARM)).toBe(1_000 + CLIPBOARD_CLEAR_MS);
  });

  it("arms the clipboard clear for a generated password, asking the host only its status", async () => {
    await unlock();
    expect(await background.handlePopup({ type: "armClipboardClear" })).toEqual({ status: open });
    expect(env.alarms.get(CLIPBOARD_CLEAR_ALARM)).toBe(1_000 + CLIPBOARD_CLEAR_MS);
    expect(host.calls.at(-1)).toEqual({ type: "status" });
  });

  it("clears the clipboard in the host when the alarm fires, starting a stopped one", async () => {
    await copyPassword();
    host.state.running = false;

    await background.alarm(CLIPBOARD_CLEAR_ALARM);

    expect(host.state.running).toBe(true);
    expect(host.calls.at(-1)).toEqual({ type: "clearClipboard" });
    expect(env.alarms.has(CLIPBOARD_CLEAR_ALARM)).toBe(false);
  });

  it("clears a pending copy at once on lock", async () => {
    await unlock();
    await copyPassword();

    await background.handlePopup({ type: "lock" });

    expect(host.calls).toContainEqual({ type: "clearClipboard" });
    expect(env.alarms.has(CLIPBOARD_CLEAR_ALARM)).toBe(false);
  });

  it("clears a copy still pending from the last browser run on startup", async () => {
    await unlock();
    await copyPassword();
    host.state.running = false;

    await background.startup();

    expect(host.calls.at(-1)).toEqual({ type: "clearClipboard" });
    expect(env.alarms.size).toBe(0);
  });

  it("starts no host on startup without a pending copy", async () => {
    await background.startup();
    expect(host.state.running).toBe(false);
  });

  it("leaves the clipboard alone on lock without a pending copy", async () => {
    await unlock();
    await background.handlePopup({ type: "lock" });
    expect(host.calls).not.toContainEqual({ type: "clearClipboard" });
  });
});

const FRAME: LoginFrame = {
  tabId: 7,
  frameId: 0,
  url: "https://mail.example.com/login",
  origin: "https://mail.example.com",
  crossOrigin: false,
  topOrigin: "https://mail.example.com",
};

describe("inline menu", () => {
  const openMenu = async (frame: LoginFrame = FRAME) => (await background.loginField(frame)).token;

  it("lists the frame's logins for its menu, from the URL the browser reported, never a password", async () => {
    await unlock();
    const token = await openMenu();

    const reply = await background.handleMenu({ type: "logins", token }, from(FRAME.tabId));

    expect(host.calls.at(-1)).toEqual({ type: "logins", query: "", pageUrl: FRAME.url });
    expect(reply).toEqual({
      state: "open",
      page: { host: "mail.example.com", crossOrigin: false },
      logins: [
        {
          recordId: "exact",
          title: "Mail",
          username: "me",
          host: "mail.example.com",
          confirm: false,
        },
        { recordId: "cover", title: "Example", host: "example.com", confirm: true },
      ],
    });
  });

  it("gives the content script a token only, and keeps the frame in storage.session", async () => {
    await unlock();
    const reply = await background.loginField(FRAME);
    expect(reply).toEqual({ token: "token-1" });
    expect(env.session.get("menuFrames")).toEqual({ "token-1": FRAME });
    expect(host.calls.some((call) => call.type === "logins")).toBe(false);
  });

  it("asks for a confirm for every login in a frame of another origin than the top page", async () => {
    await unlock();
    const frame = { ...FRAME, frameId: 3, crossOrigin: true };
    const token = await openMenu(frame);

    const reply = await background.handleMenu({ type: "logins", token }, from(frame.tabId));

    expect(reply).toMatchObject({ page: { crossOrigin: true } });
    expect(reply.state === "open" && reply.logins.map((login) => login.confirm)).toEqual([
      true,
      true,
    ]);
  });

  it("fills an exact match on one click, into the frame it was opened for", async () => {
    await unlock();
    const token = await openMenu();

    const reply = await background.handleMenu(
      { type: "fill", token, recordId: "exact", confirmed: false },
      from(FRAME.tabId),
    );

    expect(reply).toEqual({ state: "fill", outcome: "filled" });
    expect(host.calls.at(-1)).toEqual({ type: "credentials", recordId: "exact", purpose: "fill" });
    expect(env.sent).toEqual([
      {
        tabId: 7,
        frameId: 0,
        message: {
          target: "content",
          fill: { username: "me", password: "pw", origin: "https://mail.example.com" },
        },
      },
    ]);
  });

  it("fills a covering domain only once the user confirmed it", async () => {
    await unlock();
    const token = await openMenu();
    const fill = (confirmed: boolean) =>
      background.handleMenu(
        { type: "fill", token, recordId: "cover", confirmed },
        from(FRAME.tabId),
      );

    expect(await fill(false)).toEqual({ state: "fill", outcome: "confirm" });
    expect(host.calls.some((call) => call.type === "credentials")).toBe(false);
    expect(env.sent).toEqual([]);

    expect(await fill(true)).toEqual({ state: "fill", outcome: "filled" });
    expect(env.sent).toHaveLength(1);
  });

  it("never fills an exact match in a cross-origin frame without a confirm", async () => {
    await unlock();
    const frame = { ...FRAME, frameId: 3, crossOrigin: true };
    const token = await openMenu(frame);

    const reply = await background.handleMenu(
      { type: "fill", token, recordId: "exact", confirmed: false },
      from(frame.tabId),
    );

    expect(reply).toEqual({ state: "fill", outcome: "confirm" });
    expect(env.sent).toEqual([]);
  });

  it("refuses a login the frame isn't offered", async () => {
    await unlock();
    const token = await openMenu();
    const reply = await background.handleMenu(
      { type: "fill", token, recordId: "r1", confirmed: true },
      from(FRAME.tabId),
    );
    expect(reply).toEqual({ state: "fill", outcome: "not_listed" });
    expect(env.sent).toEqual([]);
  });

  it("answers nothing for an unknown token or a menu in another tab", async () => {
    await unlock();
    const token = await openMenu();
    expect(
      await background.handleMenu({ type: "logins", token: "guess" }, from(FRAME.tabId)),
    ).toEqual({
      state: "gone",
    });
    expect(await background.handleMenu({ type: "logins", token }, from(8))).toEqual({
      state: "gone",
    });
    expect(
      await background.handleMenu(
        { type: "fill", token, recordId: "exact", confirmed: true },
        from(8),
      ),
    ).toEqual({ state: "gone" });
    expect(env.sent).toEqual([]);
  });

  it("says locked without starting a host, and locks first when the auto-lock is due", async () => {
    const token = await openMenu();
    expect(await background.handleMenu({ type: "logins", token }, from(FRAME.tabId))).toEqual({
      state: "locked",
    });
    expect(host.state.running).toBe(false);

    await unlock();
    env.clock.now += AUTO_LOCK_MS + 1;
    expect(await background.handleMenu({ type: "logins", token }, from(FRAME.tabId))).toEqual({
      state: "locked",
    });
    expect(host.state.unlocked).toBeNull();
  });

  it("restarts the auto-lock on a fill, not on a listing", async () => {
    await unlock();
    const token = await openMenu();
    env.clock.now += 60_000;
    await background.handleMenu({ type: "logins", token }, from(FRAME.tabId));
    expect(env.alarms.get(AUTO_LOCK_ALARM)).toBe(1_000 + AUTO_LOCK_MS);

    await background.handleMenu(
      { type: "fill", token, recordId: "exact", confirmed: false },
      from(FRAME.tabId),
    );
    expect(env.alarms.get(AUTO_LOCK_ALARM)).toBe(env.clock.now + AUTO_LOCK_MS);
  });

  it("passes on why the frame's content script filled nothing", async () => {
    await unlock();
    const token = await openMenu();
    const fill = () =>
      background.handleMenu(
        { type: "fill", token, recordId: "exact", confirmed: false },
        from(FRAME.tabId),
      );

    env.frames.reply = { filled: false, reason: "moved" };
    expect(await fill()).toEqual({ state: "fill", outcome: "moved" });
    env.frames.reply = new Error("Could not establish connection");
    expect(await fill()).toEqual({ state: "fill", outcome: "no_script" });
  });

  it("binds the token to the first menu frame that asks with it, so a copy the page frames gets nothing", async () => {
    await unlock();
    const token = await openMenu();
    expect(await background.handleMenu({ type: "logins", token }, from(7))).toMatchObject({
      state: "open",
    });
    const copy = from(7, PAGE_FRAME_ID + 1);
    expect(await background.handleMenu({ type: "logins", token }, copy)).toEqual({ state: "gone" });
    expect(
      await background.handleMenu(
        { type: "fill", token, recordId: "exact", confirmed: false },
        copy,
      ),
    ).toEqual({ state: "gone" });
    expect(env.sent).toEqual([]);
    expect(
      await background.handleMenu(
        { type: "fill", token, recordId: "exact", confirmed: false },
        from(7),
      ),
    ).toEqual({ state: "fill", outcome: "filled" });
  });

  it("asks the frame's content script whether it showed the menu long enough, and fills nothing if not", async () => {
    await unlock();
    const token = await openMenu();
    const fill = () =>
      background.handleMenu({ type: "fill", token, recordId: "exact", confirmed: false }, from(7));

    env.frames.shown = false;
    expect(await fill()).toEqual({ state: "fill", outcome: "hidden" });
    expect(env.asked).toEqual([
      {
        tabId: 7,
        frameId: 0,
        message: { target: "content", frameShown: { page: "menu", frameId: PAGE_FRAME_ID } },
      },
    ]);
    env.frames.shown = new Error("Could not establish connection");
    expect(await fill()).toEqual({ state: "fill", outcome: "hidden" });
    expect(host.calls.some((call) => call.type === "credentials")).toBe(false);
    expect(env.sent).toEqual([]);
    expect(env.alarms.get(AUTO_LOCK_ALARM)).toBe(1_000 + AUTO_LOCK_MS);
  });

  it("keeps one token per frame and a bounded number of frames", async () => {
    const first = await openMenu();
    const second = await openMenu();
    expect(Object.keys(env.session.get("menuFrames") as object)).toEqual([second]);
    expect(first).not.toBe(second);

    for (let frameId = 1; frameId <= MENU_FRAMES_LIMIT + 5; frameId++)
      await openMenu({ ...FRAME, frameId });
    expect(Object.keys(env.session.get("menuFrames") as object)).toHaveLength(MENU_FRAMES_LIMIT);
  });
});

describe("save and update a captured login", () => {
  const LOGIN = { username: "me", password: "new-pw" };
  const ORIGIN_LOGIN = { origin: FRAME.origin, ...LOGIN };
  const subframe: LoginFrame = { ...FRAME, frameId: 3, origin: "https://login.example.net" };
  const sameSiteFrame: LoginFrame = {
    ...FRAME,
    frameId: 3,
    origin: "https://accounts.mail.example.com",
    crossOrigin: true,
  };

  it("keeps a login captured while locked in storage.session, with a badge, and starts no host", async () => {
    await background.captured(FRAME, LOGIN);

    expect(env.session.get("pendingLogin")).toEqual({
      ...ORIGIN_LOGIN,
      token: "token-1",
      tabId: FRAME.tabId,
      capturedAt: 1_000,
      pageOrigin: FRAME.origin,
    });
    expect(env.badge.text).toBe("1");
    expect(env.alarms.get(PENDING_LOGIN_ALARM)).toBe(1_000 + PENDING_LOGIN_MS);
    expect(host.state.running).toBe(false);
    expect(env.sent).toEqual([]);
  });

  it("takes the origin from the frame the browser reported, and its top page", async () => {
    await background.captured(sameSiteFrame, LOGIN);
    expect(env.session.get("pendingLogin")).toMatchObject({
      origin: "https://accounts.mail.example.com",
      pageOrigin: "https://mail.example.com",
    });
  });

  it("keeps no top page for a frame of another site, so only the popup offers it", async () => {
    await background.captured(subframe, LOGIN);
    expect(env.session.get("pendingLogin")).toMatchObject({ origin: "https://login.example.net" });
    expect(env.session.get("pendingLogin")).not.toHaveProperty("pageOrigin");
  });

  it("offers it in the popup after the unlock, never with the password", async () => {
    await background.captured(FRAME, LOGIN);
    expect(await background.handlePopup({ type: "pendingLogin" })).toEqual({ status: locked });

    await unlock();
    const reply = await background.handlePopup({ type: "pendingLogin" });

    expect(reply).toEqual({
      status: open,
      pendingLogin: { kind: "save", host: "mail.example.com", username: "me" },
    });
    expect(host.calls.at(-1)).toEqual({ type: "saveOffer", login: ORIGIN_LOGIN });
    expect(JSON.stringify(reply)).not.toContain("new-pw");
  });

  it("saves it from the popup through the host, then forgets it and clears the badge", async () => {
    await background.captured(FRAME, LOGIN);
    await unlock();
    host.state.offer = { kind: "update", recordId: "exact", title: "Mail" };

    const reply = await background.handlePopup({ type: "savePending", recordId: "exact" });

    expect(reply).toEqual({ status: open, saved: true });
    expect(host.calls.at(-1)).toEqual({
      type: "saveLogin",
      login: ORIGIN_LOGIN,
      recordId: "exact",
    });
    expect(env.session.has("pendingLogin")).toBe(false);
    expect(env.badge.text).toBe("");
  });

  it("keeps it when the save failed, and drops it when the popup dismisses it", async () => {
    await background.captured(FRAME, LOGIN);
    await unlock();
    host.state.saves = false;

    expect(await background.handlePopup({ type: "savePending" })).toEqual({
      status: open,
      saved: false,
    });
    expect(env.session.has("pendingLogin")).toBe(true);

    await background.handlePopup({ type: "dismissPending" });
    expect(env.session.has("pendingLogin")).toBe(false);
    expect(env.badge.text).toBe("");
  });

  it("drops it after five minutes, on lock and on a browser start", async () => {
    await background.captured(FRAME, LOGIN);
    env.clock.now += PENDING_LOGIN_MS;
    await background.alarm(PENDING_LOGIN_ALARM);
    expect(env.session.has("pendingLogin")).toBe(false);
    expect(env.badge.text).toBe("");

    await unlock();
    await background.captured(FRAME, LOGIN);
    await background.handlePopup({ type: "lock" });
    expect(env.session.has("pendingLogin")).toBe(false);

    await background.captured(FRAME, LOGIN);
    await background.startup();
    expect(env.session.has("pendingLogin")).toBe(false);
    expect(env.badge.text).toBe("");
  });

  it("drops it when the open profile is removed, which the host does before any lock", async () => {
    await unlock();
    await background.captured(FRAME, LOGIN);
    const before = host.calls.length;
    const reply = await background.handlePopup({ type: "removeProfile", profileId: "p1" });

    expect(reply).toMatchObject({ removed: true, status: { unlocked: false } });
    expect(host.calls[before]?.type).toBe("removeProfile");
    expect(env.session.size).toBe(0);
    expect(env.badge.text).toBe("");
  });

  it("keeps it when a profile is removed while locked", async () => {
    await background.captured(FRAME, LOGIN);
    await background.handlePopup({ type: "removeProfile", profileId: "p2" });
    expect(env.session.has("pendingLogin")).toBe(true);
  });

  it("drops it when the vault is locked from elsewhere", async () => {
    await unlock();
    await background.captured(FRAME, LOGIN);
    await background.hostChanged(null, 1);
    expect(env.session.has("pendingLogin")).toBe(false);
  });

  it("keeps it through a failed unlock", async () => {
    await background.captured(FRAME, LOGIN);
    await unlock("wrong");
    expect(env.session.has("pendingLogin")).toBe(true);
  });

  it("keeps only the newest capture", async () => {
    await background.captured(FRAME, LOGIN);
    await background.captured(subframe, { username: "you", password: "other" });
    expect(env.session.get("pendingLogin")).toMatchObject({
      origin: subframe.origin,
      username: "you",
      token: "token-2",
    });
  });

  it("unlocked, tells the tab's top frame to ask for the save prompt, without the token", async () => {
    await unlock();
    await background.captured(sameSiteFrame, LOGIN);

    expect(env.sent).toEqual([
      { tabId: 7, frameId: 0, message: { target: "content", savePrompt: true } },
    ]);
    expect(await background.savePromptCheck(FRAME)).toEqual({ token: "token-1" });
  });

  it("unlocked, opens no save prompt for a frame of another site, and offers it in the popup", async () => {
    await unlock();
    await background.captured(subframe, LOGIN);

    expect(env.sent).toEqual([]);
    expect(await background.savePromptCheck(FRAME)).toBeUndefined();
    expect(env.session.has("pendingLogin")).toBe(true);
    expect(env.badge.text).toBe("1");
    expect(await background.handlePopup({ type: "pendingLogin" })).toMatchObject({
      pendingLogin: { kind: "save", host: "login.example.net", username: "me" },
    });
  });

  it("unlocked, keeps nothing the vault holds as captured", async () => {
    await unlock();
    host.state.offer = undefined;
    await background.captured(FRAME, LOGIN);
    expect(env.session.has("pendingLogin")).toBe(false);
    expect(env.sent).toEqual([]);
    expect(env.badge.text).toBe("");
  });

  it("gives the top frame of the tab's next page the prompt's token, unlocked only", async () => {
    await background.captured(FRAME, LOGIN);
    expect(await background.savePromptCheck(FRAME)).toBeUndefined();

    await unlock();
    expect(await background.savePromptCheck(FRAME)).toEqual({ token: "token-1" });
    expect(await background.savePromptCheck({ ...FRAME, frameId: 2 })).toBeUndefined();
    expect(await background.savePromptCheck({ ...FRAME, tabId: 8 })).toBeUndefined();
  });

  describe("gives the token only to a page on the captured page's site", () => {
    const top = (url: string): LoginFrame => {
      const { origin } = new URL(url);
      return { ...FRAME, url, origin, topOrigin: origin };
    };
    const capturedOn = async (url: string) => {
      await unlock();
      await background.captured(top(url), LOGIN);
    };

    it("the same origin", async () => {
      await capturedOn("https://login.example.com/sign-in");
      expect(await background.savePromptCheck(top("https://login.example.com/home"))).toEqual({
        token: "token-1",
      });
    });

    it("a redirect inside the site (a domain above or below the captured host)", async () => {
      await capturedOn("https://login.example.com/sign-in");
      expect(await background.savePromptCheck(top("https://example.com/"))).toEqual({
        token: "token-1",
      });
      expect(await background.savePromptCheck(top("https://app.login.example.com/"))).toEqual({
        token: "token-1",
      });
    });

    it("not another site, nor a sibling host, and it keeps the login for the popup", async () => {
      await capturedOn("https://login.example.com/sign-in");
      expect(await background.savePromptCheck(top("https://evil.test/"))).toBeUndefined();
      expect(await background.savePromptCheck(top("https://app.example.com/"))).toBeUndefined();
      expect(env.session.has("pendingLogin")).toBe(true);
      expect(await background.handlePopup({ type: "pendingLogin" })).toMatchObject({
        pendingLogin: { host: "login.example.com" },
      });
    });

    it("not an http page after an https capture", async () => {
      await capturedOn("https://example.com/sign-in");
      expect(await background.savePromptCheck(top("http://example.com/"))).toBeUndefined();
    });

    it("not for an https frame captured in an http top page, which keeps the popup's offer", async () => {
      await unlock();
      const frame: LoginFrame = {
        ...FRAME,
        frameId: 3,
        origin: "https://login.example.com",
        crossOrigin: true,
        topOrigin: "http://example.com",
      };
      await background.captured(frame, LOGIN);
      expect(env.session.get("pendingLogin")).not.toHaveProperty("pageOrigin");
      expect(env.sent).toEqual([]);
      expect(await background.savePromptCheck(top("http://example.com/"))).toBeUndefined();
      expect(await background.handlePopup({ type: "pendingLogin" })).toMatchObject({
        pendingLogin: { host: "login.example.com" },
      });
    });

    it("only on the site of both the capturing frame and its top page", async () => {
      await unlock();
      const frame: LoginFrame = {
        ...FRAME,
        frameId: 3,
        origin: "https://login.example.com",
        crossOrigin: true,
        topOrigin: "https://example.com",
      };
      await background.captured(frame, LOGIN);
      expect(env.session.get("pendingLogin")).toMatchObject({ pageOrigin: "https://example.com" });
      expect(await background.savePromptCheck(top("https://other.example.com/"))).toBeUndefined();
      expect(await background.savePromptCheck(top("https://example.com/"))).toEqual({
        token: "token-1",
      });
      expect(await background.savePromptCheck(top("https://login.example.com/"))).toEqual({
        token: "token-1",
      });
    });

    it("not when the browser didn't say the captured top page", async () => {
      await unlock();
      await background.captured({ ...subframe, topOrigin: undefined }, LOGIN);
      expect(await background.savePromptCheck(FRAME)).toBeUndefined();
    });
  });

  it("serves the save prompt its offer and saves on its word, for its token and tab only", async () => {
    await unlock();
    await background.captured(FRAME, LOGIN);

    expect(await background.handleSave({ type: "offer", token: "guess" }, from(7))).toEqual({
      state: "gone",
    });
    expect(await background.handleSave({ type: "offer", token: "token-1" }, from(8))).toEqual({
      state: "gone",
    });
    expect(await background.handleSave({ type: "offer", token: "token-1" }, from(7))).toEqual({
      state: "open",
      offer: { kind: "save", host: "mail.example.com", username: "me" },
    });
    expect(await background.handleSave({ type: "save", token: "token-1" }, from(7))).toEqual({
      state: "saved",
    });
    expect(host.calls.at(-1)).toEqual({ type: "saveLogin", login: ORIGIN_LOGIN });
    expect(env.session.has("pendingLogin")).toBe(false);
  });

  it("passes a choice of logins to the prompt and saves the one picked", async () => {
    await unlock();
    const noName = { username: "", password: "new-pw" };
    host.state.offer = {
      kind: "choose",
      logins: [
        { recordId: "alt", title: "Alt mail", username: "you" },
        { recordId: "exact", title: "Mail", username: "me" },
      ],
    };
    await background.captured(FRAME, noName);

    expect(await background.handleSave({ type: "offer", token: "token-1" }, from(7))).toEqual({
      state: "open",
      offer: { ...host.state.offer, host: "mail.example.com", username: "" },
    });
    expect(
      await background.handleSave({ type: "save", token: "token-1", recordId: "alt" }, from(7)),
    ).toEqual({ state: "saved" });
    expect(host.calls.at(-1)).toEqual({
      type: "saveLogin",
      login: { origin: FRAME.origin, ...noName },
      recordId: "alt",
    });
  });

  it("saves nothing when the top frame's content script didn't see the prompt shown long enough", async () => {
    await unlock();
    await background.captured(FRAME, LOGIN);
    env.frames.shown = false;

    expect(await background.handleSave({ type: "save", token: "token-1" }, from(7))).toEqual({
      state: "hidden",
    });
    expect(env.asked).toEqual([
      {
        tabId: 7,
        frameId: 0,
        message: { target: "content", frameShown: { page: "save", frameId: PAGE_FRAME_ID } },
      },
    ]);
    expect(host.calls.some((call) => call.type === "saveLogin")).toBe(false);
    expect(env.session.has("pendingLogin")).toBe(true);
  });

  it("binds the token to the first prompt frame that asks, and anew once a page asks for the prompt", async () => {
    await unlock();
    await background.captured(FRAME, LOGIN);
    const offer = { type: "offer", token: "token-1" } as const;
    const copy = from(7, PAGE_FRAME_ID + 1);

    expect(await background.handleSave(offer, from(7))).toMatchObject({ state: "open" });
    expect(await background.handleSave(offer, copy)).toEqual({ state: "gone" });
    expect(await background.handleSave({ type: "save", token: "token-1" }, copy)).toEqual({
      state: "gone",
    });
    expect(host.calls.some((call) => call.type === "saveLogin")).toBe(false);

    // The next page of the sign-in frames a prompt of its own.
    expect(await background.savePromptCheck(FRAME)).toEqual({ token: "token-1" });
    expect(await background.handleSave(offer, copy)).toMatchObject({ state: "open" });
    expect(await background.handleSave(offer, from(7))).toEqual({ state: "gone" });
  });

  it("restarts the auto-lock on a save, not on an offer", async () => {
    await unlock();
    await background.captured(FRAME, LOGIN);
    env.clock.now += 60_000;
    await background.handleSave({ type: "offer", token: "token-1" }, from(7));
    expect(env.alarms.get(AUTO_LOCK_ALARM)).toBe(1_000 + AUTO_LOCK_MS);

    await background.handleSave({ type: "save", token: "token-1" }, from(7));
    expect(env.alarms.get(AUTO_LOCK_ALARM)).toBe(env.clock.now + AUTO_LOCK_MS);
  });

  it("drops it when the save prompt is dismissed", async () => {
    await unlock();
    await background.captured(FRAME, LOGIN);
    expect(await background.handleSave({ type: "dismiss", token: "token-1" }, from(7))).toEqual({
      state: "gone",
    });
    expect(env.session.has("pendingLogin")).toBe(false);
  });

  it("has nothing left for a save prompt once the vault locked behind it", async () => {
    await unlock();
    await background.captured(FRAME, LOGIN);
    // A lock drops the login with it: the prompt has nothing left.
    await background.handlePopup({ type: "lock" });
    expect(await background.handleSave({ type: "offer", token: "token-1" }, from(7))).toEqual({
      state: "gone",
    });
  });
});

describe("passkey requests", () => {
  const REQUEST: PasskeyCreateRequest = {
    rpName: "Example",
    userId: "AQ",
    userName: "alice",
    userDisplayName: "Alice",
    challenge: "AgICAg",
    algorithms: [-7],
    residentKey: "required",
    excludeCredentials: ["BAU"],
    credProps: false,
  };
  const VIEW = { rpId: "login.example.com", userName: "alice", displayName: "Alice" };
  /** The frame whose page asked: a same-origin frame of tab 1. */
  const FRAME: LoginFrame = {
    tabId: 1,
    frameId: 2,
    url: "https://login.example.com/signup",
    origin: "https://login.example.com",
    crossOrigin: false,
    topOrigin: "https://login.example.com",
  };
  const results = () =>
    env.sent.filter(
      ({ message }) =>
        typeof message === "object" && message !== null && "passkeyResult" in message,
    );

  async function requested(request = REQUEST, frame = FRAME) {
    const reply = await background.passkeyCreate(frame, request);
    if (!("token" in reply)) throw new Error("no token");
    return reply.token;
  }

  it("takes a request the provider serves, locked or not, without starting a host", async () => {
    expect(await background.passkeyCreate(FRAME, REQUEST)).toEqual({ token: "token-1" });
    expect(host.state.running).toBe(false);
    expect(await background.handlePasskey({ type: "offer", token: "token-1" }, from(1))).toEqual({
      state: "locked",
      passkey: VIEW,
    });
    expect(host.state.running).toBe(false);
  });

  it("leaves a cross-origin frame, an rpId of another site and a request it can't serve to the browser", async () => {
    expect(await background.passkeyCreate({ ...FRAME, crossOrigin: true }, REQUEST)).toEqual({
      native: true,
    });
    expect(await background.passkeyCreate(FRAME, { ...REQUEST, rpId: "other.com" })).toEqual({
      native: true,
    });
    expect(await background.passkeyCreate(FRAME, { ...REQUEST, algorithms: [-257] })).toEqual({
      native: true,
    });
    expect(env.session.has("passkeyRequest")).toBe(false);
  });

  it("offers the passkey once unlocked, or says the vault holds an excluded one", async () => {
    await unlock();
    const token = await requested();
    expect(await background.handlePasskey({ type: "offer", token }, from(1))).toEqual({
      state: "open",
      passkey: VIEW,
    });
    expect(host.calls.at(-1)).toEqual({
      type: "passkeyOffer",
      rpId: "login.example.com",
      excludeCredentials: ["BAU"],
    });

    host.state.passkeyExists = true;
    expect(await background.handlePasskey({ type: "offer", token }, from(1))).toEqual({
      state: "exists",
      passkey: VIEW,
    });
    // WebAuthn: closing after an excluded credential was found is an InvalidStateError.
    expect(await background.handlePasskey({ type: "cancel", token }, from(1))).toEqual({
      state: "gone",
    });
    expect(results()).toEqual([
      {
        tabId: 1,
        frameId: 2,
        message: {
          target: "content",
          passkeyResult: { token, result: { error: "InvalidStateError" } },
        },
      },
    ]);
  });

  it("binds the token to the first prompt frame that asks with it: a copy the page framed gets nothing", async () => {
    await unlock();
    const token = await requested();
    expect((await background.handlePasskey({ type: "offer", token }, from(1))).state).toBe("open");

    expect(await background.handlePasskey({ type: "create", token }, from(1, 77))).toEqual({
      state: "gone",
    });
    expect(await background.handlePasskey({ type: "offer", token }, from(2))).toEqual({
      state: "gone",
    });
    expect(await background.handlePasskey({ type: "offer", token: "guess" }, from(1))).toEqual({
      state: "gone",
    });
    expect(host.calls.some((call) => call.type === "createPasskey")).toBe(false);
  });

  it("makes the passkey only once the requesting frame saw the prompt shown, and hands it to that frame", async () => {
    await unlock();
    const token = await requested();
    await background.handlePasskey({ type: "offer", token }, from(1));

    env.frames.shown = false;
    expect(await background.handlePasskey({ type: "create", token }, from(1))).toEqual({
      state: "hidden",
    });
    expect(env.asked.at(-1)).toEqual({
      tabId: 1,
      frameId: 2,
      message: { target: "content", frameShown: { page: "passkey", frameId: PAGE_FRAME_ID } },
    });
    expect(host.calls.some((call) => call.type === "createPasskey")).toBe(false);

    env.frames.shown = true;
    env.clock.now += 1_000;
    expect(await background.handlePasskey({ type: "create", token }, from(1))).toEqual({
      state: "created",
    });
    expect(host.calls.at(-1)).toEqual({
      type: "createPasskey",
      request: REQUEST,
      rpId: "login.example.com",
      origin: "https://login.example.com",
    });
    expect(results()).toEqual([
      {
        tabId: 1,
        frameId: 2,
        message: {
          target: "content",
          passkeyResult: { token, result: { credential: PASSKEY_CREDENTIAL } },
        },
      },
    ]);
    // A save is use of the vault: the auto-lock restarts.
    expect(env.alarms.get(AUTO_LOCK_ALARM)).toBe(env.clock.now + AUTO_LOCK_MS);
    expect(await background.handlePasskey({ type: "offer", token }, from(1))).toEqual({
      state: "gone",
    });
  });

  it("hands the request to the browser's create on Use browser passkey instead", async () => {
    const token = await requested();
    expect(await background.handlePasskey({ type: "native", token }, from(1))).toEqual({
      state: "gone",
    });
    expect(results().map(({ message }) => message)).toEqual([
      { target: "content", passkeyResult: { token, result: { native: true } } },
    ]);
    expect(env.session.has("passkeyRequest")).toBe(false);
  });

  it("cancels an older request when a page asks again, and drops one its page aborted", async () => {
    const first = await requested();
    const second = await requested();
    expect(results().map(({ message }) => message)).toEqual([
      { target: "content", passkeyResult: { token: first, result: { error: "NotAllowedError" } } },
    ]);

    await background.passkeyAbort({ ...FRAME, frameId: 5 });
    expect(env.session.has("passkeyRequest")).toBe(true);
    await background.passkeyAbort(FRAME);
    expect(await background.handlePasskey({ type: "offer", token: second }, from(1))).toEqual({
      state: "gone",
    });
  });

  it("forgets a request after PASSKEY_REQUEST_MS", async () => {
    const token = await requested();
    env.clock.now += PASSKEY_REQUEST_MS;
    expect(await background.handlePasskey({ type: "offer", token }, from(1))).toEqual({
      state: "gone",
    });
  });
});

describe("passkey sign-in requests", () => {
  const GET: PasskeyGetRequest = {
    challenge: "CQkJCQ",
    allowCredentials: ["q0VTn8kq3vL0Yb2dE5xwRg"],
  };
  const FRAME: LoginFrame = {
    tabId: 1,
    frameId: 2,
    url: "https://login.example.com/signin",
    origin: "https://login.example.com",
    crossOrigin: false,
    topOrigin: "https://login.example.com",
  };
  const results = () =>
    env.sent
      .map(({ message }) => message)
      .filter(
        (message) => typeof message === "object" && message !== null && "passkeyResult" in message,
      );

  async function requested(request = GET) {
    const reply = await background.passkeyGet(FRAME, request);
    if (!("token" in reply)) throw new Error("no token");
    return reply.token;
  }

  it("takes a sign-in locked or not and says to unlock, without starting a host", async () => {
    const token = await requested();
    expect(await background.handlePasskey({ type: "offer", token }, from(1))).toEqual({
      state: "signInLocked",
      rpId: "login.example.com",
    });
    expect(host.state.running).toBe(false);
  });

  it("refuses an rpId the page may not use and a cross-origin frame: the browser's get", async () => {
    expect(await background.passkeyGet(FRAME, { ...GET, rpId: "other.com" })).toEqual({
      native: true,
    });
    expect(await background.passkeyGet(FRAME, { ...GET, rpId: "com" })).toEqual({ native: true });
    expect(await background.passkeyGet({ ...FRAME, crossOrigin: true }, GET)).toEqual({
      native: true,
    });
    expect(await background.passkeyGet(FRAME, { ...GET, rpId: "example.com" })).toEqual({
      token: "token-1",
    });
  });

  it("lists the vault's passkeys for the rpId, limited by allowCredentials", async () => {
    await unlock();
    const token = await requested();
    expect(await background.handlePasskey({ type: "offer", token }, from(1))).toEqual({
      state: "choose",
      rpId: "login.example.com",
      accounts: [PASSKEY_ACCOUNT],
    });
    expect(host.calls.at(-1)).toEqual({
      type: "passkeyAccounts",
      rpId: "login.example.com",
      allowCredentials: GET.allowCredentials,
    });
  });

  it("hands a sign-in without a matching passkey to the browser's get", async () => {
    await unlock();
    host.state.passkeyAccounts = [];
    const token = await requested();
    expect(await background.handlePasskey({ type: "offer", token }, from(1))).toEqual({
      state: "gone",
    });
    expect(results()).toEqual([
      { target: "content", passkeyResult: { token, result: { native: true } } },
    ]);
  });

  it("signs only once the requesting frame saw the prompt shown, and hands the assertion to that frame", async () => {
    await unlock();
    const token = await requested();
    await background.handlePasskey({ type: "offer", token }, from(1));
    const sign = { type: "sign" as const, token, credentialId: PASSKEY_ACCOUNT.credentialId };

    env.frames.shown = false;
    expect(await background.handlePasskey(sign, from(1))).toEqual({ state: "hidden" });
    expect(host.calls.some((call) => call.type === "signPasskey")).toBe(false);
    expect(await background.handlePasskey(sign, from(1, 77))).toEqual({ state: "gone" });

    env.frames.shown = true;
    env.clock.now += 1_000;
    expect(await background.handlePasskey(sign, from(1))).toEqual({ state: "signed" });
    expect(host.calls.at(-1)).toEqual({
      type: "signPasskey",
      request: GET,
      rpId: "login.example.com",
      origin: "https://login.example.com",
      credentialId: PASSKEY_ACCOUNT.credentialId,
    });
    expect(env.sent.at(-1)).toEqual({
      tabId: 1,
      frameId: 2,
      message: {
        target: "content",
        passkeyResult: { token, result: { assertion: PASSKEY_ASSERTION } },
      },
    });
    // A sign-in is use of the vault: the auto-lock restarts.
    expect(env.alarms.get(AUTO_LOCK_ALARM)).toBe(env.clock.now + AUTO_LOCK_MS);
    expect(env.session.has("passkeyRequest")).toBe(false);
  });

  it("fails a passkey the host won't sign with, and never mixes up create and sign", async () => {
    await unlock();
    const token = await requested();
    await background.handlePasskey({ type: "offer", token }, from(1));
    expect(
      await background.handlePasskey({ type: "sign", token, credentialId: "BAU" }, from(1)),
    ).toEqual({ state: "failed" });
    expect(await background.handlePasskey({ type: "create", token }, from(1))).toEqual({
      state: "gone",
    });
    expect(host.calls.some((call) => call.type === "createPasskey")).toBe(false);

    const create = await background.passkeyCreate(FRAME, {
      rpName: "Example",
      userId: "AQ",
      userName: "alice",
      userDisplayName: "",
      challenge: "AgICAg",
      algorithms: [-7],
      residentKey: "required",
      excludeCredentials: [],
      credProps: false,
    });
    const createToken = "token" in create ? create.token : "";
    expect(
      await background.handlePasskey(
        { type: "sign", token: createToken, credentialId: "BAU" },
        from(1),
      ),
    ).toEqual({ state: "gone" });
  });

  it("goes to the browser's get on Use browser passkey instead, and a cancel rejects", async () => {
    const token = await requested();
    expect(await background.handlePasskey({ type: "native", token }, from(1))).toEqual({
      state: "gone",
    });
    const second = await requested();
    expect(await background.handlePasskey({ type: "cancel", token: second }, from(1))).toEqual({
      state: "gone",
    });
    expect(results()).toEqual([
      { target: "content", passkeyResult: { token, result: { native: true } } },
      { target: "content", passkeyResult: { token: second, result: { error: "NotAllowedError" } } },
    ]);
  });
});

describe("unlock through the desktop app", () => {
  it("opens the profile with the app's bundle and keeps it like a password unlock, never in the reply", async () => {
    const reply = await background.handlePopup({ type: "desktopUnlock", profileId: "p1" });

    expect(reply).toEqual({ status: open, desktop: { available: true, paired: true } });
    expect(JSON.stringify(reply)).not.toContain(UNLOCKED.bundle.accountKeyB64);
    expect(host.calls).toContainEqual({ type: "restore", unlocked: UNLOCKED });
    expect(env.session.get("unlocked")).toEqual({
      unlocked: UNLOCKED,
      lockAt: 1_000 + AUTO_LOCK_MS,
    });
    expect(env.alarms.get(AUTO_LOCK_ALARM)).toBe(1_000 + AUTO_LOCK_MS);
  });

  it("stays locked and says why when the app doesn't unlock", async () => {
    desktop.state.result = { error: "locked" };
    expect(await background.handlePopup({ type: "desktopUnlock", profileId: "p1" })).toEqual({
      status: locked,
      desktop: { available: true, paired: true },
      desktopError: "locked",
    });

    desktop.state.paired = false;
    desktop.state.result = { error: "not_paired" };
    const reply = await background.handlePopup({ type: "desktopUnlock", profileId: "p1" });
    expect(reply.desktopError).toBe("not_paired");
    expect(reply.desktop?.paired).toBe(false);
    expect(env.session.has("unlocked")).toBe(false);
    expect(host.calls.some((call) => call.type === "restore")).toBe(false);
  });

  it("fails when the bundle doesn't open the profile", async () => {
    const refusing: HostLink = {
      ...host.link,
      call: async (request) =>
        request.type === "restore"
          ? { status: locked, unlocked: null, seq: 0 }
          : await host.link.call(request),
    };
    background = createBackground(
      env.api,
      refusing,
      AUTO_LOCK_MS,
      CLIPBOARD_CLEAR_MS,
      desktop.link,
    );
    const reply = await background.handlePopup({ type: "desktopUnlock", profileId: "p1" });
    expect(reply.desktopError).toBe("failed");
    expect(env.session.has("unlocked")).toBe(false);
  });

  it("answers the pairing and forget requests from the link, asking the host only for the status", async () => {
    expect(await background.handlePopup({ type: "desktopPair" })).toEqual({
      status: locked,
      desktop: { available: true, paired: false, code: "123456" },
    });
    expect(await background.handlePopup({ type: "desktopForget" })).toEqual({
      status: locked,
      desktop: { available: true, paired: false },
    });
    expect(host.calls.map((call) => call.type)).toEqual(["status", "status"]);
  });
});
