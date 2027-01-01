// @vitest-environment jsdom
import { encodeSetupCode } from "@repo/client";
import {
  createPrfCredential,
  formatSecretKey,
  generatePassphrase,
  generateSecretKey,
  getPrfOutput,
  PASSPHRASE_DEFAULTS,
  PASSWORD_DEFAULTS,
} from "@repo/crypto";
import { ThemeProvider } from "@repo/ui/providers/ThemeProvider";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopStatus,
  DesktopUnlockError,
  FillReply,
  LoginItem,
  PopupReply,
  PopupRequest,
  SaveOfferView,
  VaultStatus,
} from "../shared/protocol";
import { RELEASE_ORIGINS, verifyWebApp } from "../shared/web-verify";
import { DESKTOP_POLL_MS } from "./DesktopView";
import { SYNC_POLL_MS } from "./LoginsView";
import { Popup } from "./Popup";
import { askBackground } from "./vault-client";

vi.mock("./vault-client", () => ({ askBackground: vi.fn() }));
vi.mock("../shared/web-verify", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shared/web-verify")>()),
  verifyWebApp: vi.fn(async () => ({ status: "verified", tag: "v1" })),
}));
vi.mock("@repo/crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("@repo/crypto")>();
  return {
    ...crypto,
    generatePassphrase: vi.fn(crypto.generatePassphrase),
    getPrfOutput: vi.fn(),
    createPrfCredential: vi.fn(),
  };
});

const open: VaultStatus = {
  unlocked: true,
  mode: "online",
  activeProfileId: "p1",
  profiles: [{ profileId: "p1", mode: "linked", email: "me@example.com", label: "Me" }],
};
const locked: VaultStatus = { ...open, unlocked: false, mode: undefined };

const MAIL: LoginItem = {
  recordId: "mail",
  title: "Mail",
  username: "me",
  host: "example.com",
  fitsPage: true,
  hasTotp: true,
};
const LOOKALIKE: LoginItem = {
  ...MAIL,
  recordId: "fake",
  title: "Fake",
  host: "examp1e.com",
  fitsPage: false,
};

/** Every step the popup takes, in order, across the background, the browser and the clipboard. */
let steps: string[];
let requests: PopupRequest[];
let status: VaultStatus;
let permitted: boolean;
let tabUrl: string;
let fillReply: FillReply;
let pending: SaveOfferView | undefined;
/** The desktop app link as the background reports it; `unlock`: what its next unlock answers. */
let desktop: DesktopStatus;
let desktopUnlock: DesktopUnlockError | undefined;
/** The device login the host starts for a Touch ID prompt, and whether it asks for a code. */
let deviceLogin: { challenge: string; twoFactor: boolean } | undefined;
let root: Root;
let container: HTMLElement;

function step(request: PopupRequest): string {
  if (request.type === "credentials" || request.type === "totp")
    return `${request.type}:${request.purpose}`;
  return request.type;
}

/** A code check as the background answers it: the code, or why the login was cancelled. */
function codeError(code: string | undefined): PopupReply["error"] {
  return code ? "second_factor_invalid" : "second_factor_required";
}

/** A desktop app reply that shows the link and changes it to `next`. */
function desktopReply(next: DesktopStatus): PopupReply {
  desktop = next;
  return { status, desktop };
}

type Answers = {
  [T in PopupRequest["type"]]?: (request: Extract<PopupRequest, { type: T }>) => PopupReply;
};

// The requests the fake background answers beyond the status; any other gets the status only.
const ANSWERS: Answers = {
  logins: () => ({ status, logins: { suggested: [MAIL], results: [LOOKALIKE, MAIL] } }),
  credentials: () => ({ status, credentials: { username: "me", password: "s3cret" } }),
  totp: () => ({ status, totp: { code: "123456", expiresIn: 20 } }),
  pendingLogin: () => ({ status, ...(pending && { pendingLogin: pending }) }),
  savePending: () => ({ status, saved: true }),
  biometricPrompt: () => ({
    status,
    biometricPrompt: {
      credentialId: "Y3JlZA==",
      prfSalt: "c2FsdA==",
      ...(deviceLogin && { challenge: deviceLogin.challenge }),
    },
  }),
  biometricUnlock: (request) => {
    if (deviceLogin?.twoFactor && request.secondFactorCode !== "123456")
      return { status, error: codeError(request.secondFactorCode) };
    status = { ...open, mode: deviceLogin ? "online" : "offline", biometric: true };
    return { status };
  },
  enrollBiometric: () => {
    status = { ...status, biometric: true };
    return { status };
  },
  removeBiometric: () => {
    const { biometric: _, ...rest } = status;
    status = rest;
    return { status };
  },
  desktopStatus: () => {
    const reply = { status, desktop };
    const { outcome: _, ...rest } = desktop;
    desktop = rest;
    return reply;
  },
  desktopPair: () => desktopReply({ ...desktop, code: "042137" }),
  desktopPairCancel: () => desktopReply({ available: desktop.available, paired: false }),
  desktopForget: () => desktopReply({ ...desktop, paired: false }),
  desktopUnlock: () => {
    if (!desktopUnlock) {
      status = open;
      return { status, desktop };
    }
    if (desktopUnlock === "not_paired") desktop = { ...desktop, paired: false };
    return { status, desktop, desktopError: desktopUnlock };
  },
  unlock: (request) => {
    if (request.secondFactorCode !== "123456")
      return { status, error: codeError(request.secondFactorCode) };
    status = open;
    return { status };
  },
};

function answer(request: PopupRequest): PopupReply {
  const reply = ANSWERS[request.type] as ((request: PopupRequest) => PopupReply) | undefined;
  return reply ? reply(request) : { status };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  steps = [];
  requests = [];
  status = open;
  permitted = true;
  tabUrl = "https://example.com/login";
  fillReply = { filled: true };
  pending = undefined;
  deviceLogin = undefined;
  desktop = { available: false, paired: false };
  desktopUnlock = undefined;
  vi.mocked(askBackground).mockImplementation(async (request) => {
    requests.push(request);
    steps.push(step(request));
    return answer(request);
  });
  localStorage.clear();
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({ matches: false, media: query })),
  );
  vi.stubGlobal("chrome", {
    tabs: {
      query: async () => [{ id: 7, url: tabUrl }],
      sendMessage: vi.fn(async () => {
        steps.push("sendMessage");
        return fillReply;
      }),
    },
    permissions: {
      contains: async () => {
        steps.push("canFill");
        return permitted;
      },
      request: vi.fn(async () => true),
    },
  });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: vi.fn(async (text: string) => {
        steps.push(`write:${text}`);
      }),
    },
  });
  vi.spyOn(window, "close").mockImplementation(() => undefined);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function settle() {
  for (let i = 0; i < 5; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

async function render() {
  act(() =>
    root.render(
      <ThemeProvider>
        <Popup />
      </ThemeProvider>,
    ),
  );
  await settle();
}

function button(name: string, scope: ParentNode = container): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find(
    (el) => el.getAttribute("aria-label") === name || el.textContent === name,
  );
  if (!found) throw new Error(`No button "${name}"`);
  return found;
}

async function click(target: HTMLElement) {
  await act(async () => target.click());
  await settle();
}

function type(label: string, value: string) {
  const field = [...container.querySelectorAll("label")].find((el) => el.textContent === label);
  const input = field && document.getElementById(field.htmlFor);
  if (!(input instanceof HTMLInputElement)) throw new Error(`No field "${label}"`);
  act(() => {
    // React tracks the value through the prototype's setter; the event makes it read it.
    Reflect.set(HTMLInputElement.prototype, "value", value, input);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const suggested = () => container.querySelector<HTMLElement>("section[aria-label^='Suggested']")!;

describe("first sync", () => {
  it("shows Syncing… and fills the list in once the sync landed", async () => {
    let synced = false;
    vi.mocked(askBackground).mockImplementation(async (request) => {
      requests.push(request);
      if (request.type !== "logins") return answer(request);
      return {
        status,
        logins: synced
          ? { suggested: [], results: [MAIL] }
          : { suggested: [], results: [], syncing: true },
      };
    });
    // Only the poll's interval is faked: the search delay and `settle` run on real timers.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render();
      expect(container.textContent).toContain("Syncing…");
      expect(container.textContent).not.toContain("No logins yet.");
      const asked = () => requests.filter((r) => r.type === "logins").length;
      const first = asked();

      synced = true;
      await act(async () => {
        vi.advanceTimersByTime(SYNC_POLL_MS);
      });
      await settle();
      expect(container.textContent).toContain("Mail");
      expect(container.textContent).not.toContain("Syncing…");
      // One poll asked; the flip itself asked nothing more.
      expect(asked()).toBe(first + 1);

      await act(async () => {
        vi.advanceTimersByTime(SYNC_POLL_MS * 3);
      });
      expect(asked()).toBe(first + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("copy", () => {
  it("asks for a password copy, so the background arms the clear before handing it out", async () => {
    await render();
    await click(button("Copy password for Mail", suggested()));

    expect(steps.slice(-2)).toEqual(["credentials:copyPassword", "write:s3cret"]);
    expect(container.textContent).toContain("Password copied. Clears in");
  });

  it("asks for a username copy, which arms no clear", async () => {
    await render();
    await click(button("Copy username for Mail", suggested()));

    expect(steps.slice(-2)).toEqual(["credentials:copyUsername", "write:me"]);
    expect(requests.filter((r) => r.type === "credentials")).toEqual([
      { type: "credentials", recordId: "mail", purpose: "copyUsername" },
    ]);
  });
});

describe("fill", () => {
  it("checks the site is allowed before it asks for the login, then fills the top frame", async () => {
    await render();
    await click(button("Fill", suggested()));

    expect(steps.slice(-3)).toEqual(["canFill", "credentials:fill", "sendMessage"]);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      7,
      {
        target: "content",
        fill: { username: "me", password: "s3cret", origin: "https://example.com" },
      },
      { frameId: 0 },
    );
    expect(window.close).toHaveBeenCalled();
  });

  it.each([
    [
      "the tab moved to another origin",
      { filled: false, reason: "moved" },
      "The page changed. Open the popup again.",
    ],
    [
      "the page has no sign-in form",
      { filled: false, reason: "no_form" },
      "No sign-in form found on this page.",
    ],
  ] as const)("says why nothing was filled when %s", async (_, reply, text) => {
    fillReply = reply;
    await render();
    await click(button("Fill", suggested()));

    expect(container.querySelector("[role=alert]")?.textContent).toBe(text);
    expect(window.close).not.toHaveBeenCalled();
  });

  it("asks for no login on a site it may not run on, and offers to allow it", async () => {
    permitted = false;
    await render();
    await click(button("Fill", suggested()));

    expect(steps).not.toContain("credentials:fill");
    expect(steps).not.toContain("sendMessage");
    expect(container.textContent).toContain("Allow on this site");
  });

  it("fills a login whose website doesn't fit the page only after a confirm", async () => {
    await render();
    const results = container.querySelector<HTMLElement>("section[aria-label='All logins']")!;
    const fake = [...results.querySelectorAll("li")].find((li) =>
      li.textContent?.includes("Fake"),
    )!;

    await click(button("Fill", fake));
    const dialog = container.querySelector<HTMLElement>("[role=alertdialog]");
    expect(dialog?.textContent).toContain("Fake is saved for examp1e.com, not example.com.");
    expect(steps).not.toContain("canFill");
    expect(steps).not.toContain("credentials:fill");

    await click(button("Cancel", dialog!));
    expect(container.querySelector("[role=alertdialog]")).toBeNull();
    expect(steps).not.toContain("credentials:fill");

    await click(button("Fill", fake));
    await click(button("Fill anyway"));
    expect(steps.slice(-3)).toEqual(["canFill", "credentials:fill", "sendMessage"]);
  });

  it("asks for a confirm before filling an https login on an http page", async () => {
    tabUrl = "http://example.com/login";
    const insecure = { ...MAIL, fitsPage: false };
    vi.mocked(askBackground).mockImplementation(async (request) => {
      steps.push(step(request));
      return request.type === "logins"
        ? { status, logins: { suggested: [insecure], results: [] } }
        : answer(request);
    });
    await render();

    await click(button("Fill", suggested()));
    expect(container.querySelector("[role=alertdialog]")?.textContent).toContain(
      "example.com isn't secure (http)",
    );
    expect(steps).not.toContain("credentials:fill");
  });
});

describe("TOTP", () => {
  it("copies the matching login's code, after the background armed the clear", async () => {
    await render();
    await click(button("Copy one-time code for Mail", suggested()));

    expect(steps.slice(-2)).toEqual(["totp:copy", "write:123456"]);
    expect(container.textContent).toContain("Code 123 456 copied, valid for 20 s. Clears in");
  });

  it("fills the code into the top frame for the origin the popup saw", async () => {
    await render();
    await click(button("Fill one-time code for Mail", suggested()));

    expect(steps.slice(-3)).toEqual(["canFill", "totp:fill", "sendMessage"]);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      7,
      { target: "content", fillCode: { code: "123456", origin: "https://example.com" } },
      { frameId: 0 },
    );
    expect(window.close).toHaveBeenCalled();
  });

  it("says when the page has no code field", async () => {
    fillReply = { filled: false, reason: "no_form" };
    await render();
    await click(button("Fill one-time code for Mail", suggested()));

    expect(container.querySelector("[role=alert]")?.textContent).toBe(
      "No one-time code field found on this page.",
    );
  });

  it("fills the code of a login that doesn't fit the page only after a confirm", async () => {
    await render();
    const results = container.querySelector<HTMLElement>("section[aria-label='All logins']")!;
    const fake = [...results.querySelectorAll("li")].find((li) =>
      li.textContent?.includes("Fake"),
    )!;

    await click(button("Fill one-time code for Fake", fake));
    expect(container.querySelector("[role=alertdialog]")).not.toBeNull();
    expect(steps).not.toContain("totp:fill");

    await click(button("Fill anyway"));
    expect(steps.slice(-3)).toEqual(["canFill", "totp:fill", "sendMessage"]);
  });

  it("offers no code for a login without one", async () => {
    vi.mocked(askBackground).mockImplementation(async (request) =>
      request.type === "logins"
        ? { status, logins: { suggested: [{ ...MAIL, hasTotp: undefined }], results: [] } }
        : answer(request),
    );
    await render();
    expect(suggested().textContent).not.toContain("Code");
  });
});

describe("generator", () => {
  const generated = () => container.querySelector("output")?.textContent ?? "";

  it("generates with the saved generator defaults and copies after arming the clear", async () => {
    localStorage.setItem(
      "lutrel-generator-password-options",
      JSON.stringify({ ...PASSWORD_DEFAULTS, length: 24, symbols: false, minSymbols: 0 }),
    );
    await render();
    await click(button("Generate"));

    const password = generated();
    expect(password).toMatch(/^[A-Za-z0-9]{24}$/);

    await click(button("Copy"));
    expect(steps.slice(-2)).toEqual(["armClipboardClear", `write:${password}`]);
    expect(container.textContent).toContain("Password copied. Clears in");
  });

  it("switches to a passphrase for this password and regenerates", async () => {
    await render();
    await click(button("Generate"));
    const first = generated();

    await click(button("Regenerate"));
    const password = generated();
    expect(password).not.toBe(first);

    // The word list loads on first use, late under load: until then the old password stays shown.
    const generate = vi.mocked(generatePassphrase).getMockImplementation()!;
    let loadWordList!: () => void;
    const wordList = new Promise<void>((resolve) => (loadWordList = resolve));
    vi.mocked(generatePassphrase).mockImplementationOnce(async (options) => {
      await wordList;
      return generate(options);
    });
    await click(button("Passphrase"));
    expect(generated()).toBe(password);
    loadWordList();

    // Wait for the passphrase itself: a password can hold "-" and a word can too ("t-shirt").
    // Bounded by time, not by ticks, so a slow load under parallel runs still lands.
    const passphrase = () => {
      const last = vi.mocked(generatePassphrase).mock.settledResults.at(-1);
      return last?.type === "fulfilled" ? last.value : undefined;
    };
    const deadline = Date.now() + 10_000;
    while (generated() !== passphrase() && Date.now() < deadline) await settle();
    expect(generatePassphrase).toHaveBeenLastCalledWith(
      expect.objectContaining({ wordCount: PASSPHRASE_DEFAULTS.wordCount, separator: "-" }),
    );
    expect(generated()).toBe(passphrase());
    expect(generated()).toMatch(/^[a-z]+(-[a-z]+){3,}$/);
    expect(localStorage.getItem("lutrel-generator-mode")).toBeNull();
  });

  it("goes back to the logins", async () => {
    await render();
    await click(button("Generate"));
    await click(button("Back"));
    expect(container.querySelector("input[type=search]")).not.toBeNull();
  });
});

describe("appearance", () => {
  const html = document.documentElement;
  const radio = (name: string) =>
    container.querySelector<HTMLElement>(`[role=radio][aria-label='${name}']`)!;

  afterEach(() => {
    html.classList.remove("light", "dark");
    delete html.dataset.accent;
  });

  it("picks the theme and the accent, applies them and keeps them on this device", async () => {
    await render();
    await click(button("Appearance"));
    expect(radio("System").getAttribute("aria-checked")).toBe("true");
    expect(radio("Berry").getAttribute("aria-checked")).toBe("true");

    await click(radio("Dark"));
    await click(radio("Pine"));
    expect(html.classList.contains("dark")).toBe(true);
    expect(html.dataset.accent).toBe("pine");
    const stored = Array.from({ length: localStorage.length }, (_, i) =>
      localStorage.getItem(localStorage.key(i)!),
    );
    expect(stored).toEqual(expect.arrayContaining(["dark", "pine"]));

    act(() => root.unmount());
    root = createRoot(container);
    await render();
    await click(button("Appearance"));
    expect(radio("Dark").getAttribute("aria-checked")).toBe("true");
    expect(radio("Pine").getAttribute("aria-checked")).toBe("true");

    await click(button("Back"));
    expect(container.querySelector("input[type=search]")).not.toBeNull();
  });

  it("is there while locked too, and goes back to the unlock", async () => {
    status = locked;
    await render();
    await click(button("Appearance"));
    await click(radio("Light"));
    expect(html.classList.contains("light")).toBe(true);

    await click(button("Back"));
    expect(button("Unlock")).toBeTruthy();
  });
});

describe("unlock", () => {
  it("asks for the two-factor code when the account wants one and sends it along", async () => {
    status = locked;
    await render();
    expect(container.textContent).not.toContain("Two-factor code");

    type("Password", "pw");
    await click(button("Unlock"));
    expect(requests.at(-1)).toEqual({ type: "unlock", profileId: "p1", password: "pw" });
    expect(container.textContent).toContain("Enter the code from your authenticator app.");

    type("Two-factor code", "123456");
    await click(button("Unlock"));
    expect(requests).toContainEqual({
      type: "unlock",
      profileId: "p1",
      password: "pw",
      secondFactorCode: "123456",
    });
    expect(container.querySelector("input[type=search]")).not.toBeNull();
  });
});

describe("remove from this device", () => {
  const REMOVE = "Remove Me from this device";
  const box = () => container.querySelector("[role=alertdialog]");
  let removes: boolean;

  beforeEach(() => {
    removes = true;
    ANSWERS.pendingChanges = () => ({ status, pendingChanges: 2 });
    ANSWERS.removeProfile = ({ profileId }) => {
      const profiles = status.profiles.filter((p) => !removes || p.profileId !== profileId);
      status = { ...locked, activeProfileId: profiles[0]?.profileId ?? null, profiles };
      return { status, removed: removes };
    };
  });

  afterEach(() => {
    delete ANSWERS.pendingChanges;
    delete ANSWERS.removeProfile;
  });

  it("asks first, says what is lost, then shows the sign-in once no profile is left", async () => {
    status = locked;
    await render();
    await click(button(REMOVE));
    expect(box()?.textContent).toContain("2 changes on this device haven't synced yet");
    expect(steps).not.toContain("removeProfile");

    await click(button("Remove vault"));
    expect(requests.at(-1)).toEqual({ type: "removeProfile", profileId: "p1" });
    expect(container.textContent).not.toContain("Me");
    expect(button("Sign in")).toBeTruthy();
  });

  it("removes nothing on cancel", async () => {
    status = locked;
    await render();
    await click(button(REMOVE));
    await click(button("Cancel"));
    expect(box()).toBeNull();
    expect(steps).not.toContain("removeProfile");
  });

  it("removes only the picked profile, and warns that a local vault is the only copy", async () => {
    const other = { profileId: "p2", mode: "local" as const, email: null, label: "Local" };
    status = { ...locked, profiles: [...locked.profiles, other] };
    await render();
    await click(button("Remove Local from this device"));
    expect(box()?.textContent).toContain("only copy");
    expect(steps).not.toContain("pendingChanges");

    await click(button("Remove vault"));
    expect(requests.at(-1)).toEqual({ type: "removeProfile", profileId: "p2" });
    expect(button(REMOVE)).toBeTruthy();
  });

  it("removes the open profile, and says so when it failed", async () => {
    removes = false;
    await render();
    await click(button(REMOVE));
    await click(button("Remove vault"));
    expect(container.textContent).toContain("couldn't be removed from this device");
    expect(button("Unlock")).toBeTruthy();
  });
});

describe("desktop app", () => {
  const desktopButton = () =>
    [...container.querySelectorAll("button")].find(
      (el) => el.textContent === "Unlock with desktop app",
    );

  it("offers no desktop unlock when the app's host doesn't answer", async () => {
    status = locked;
    await render();
    expect(requests).toContainEqual({ type: "desktopStatus" });
    expect(desktopButton()).toBeUndefined();
  });

  it("unlocks a paired browser through the app", async () => {
    status = locked;
    desktop = { available: true, paired: true };
    await render();
    await click(desktopButton()!);
    expect(requests).toContainEqual({ type: "desktopUnlock", profileId: "p1" });
    expect(container.querySelector("input[type=search]")).not.toBeNull();
  });

  it("says the app is locked and keeps the password, and pairs again once the app forgot it", async () => {
    status = locked;
    desktop = { available: true, paired: true };
    desktopUnlock = "locked";
    await render();
    await click(desktopButton()!);
    expect(container.textContent).toContain("The desktop app is locked.");
    expect(button("Unlock")).toBeTruthy();

    desktopUnlock = "not_paired";
    await click(desktopButton()!);
    expect(container.textContent).toContain("The desktop app no longer knows this browser.");
    await click(desktopButton()!);
    expect(requests.at(-1)).toEqual({ type: "desktopPair" });
  });

  it("pairs on first use: shows the code, waits for the app, then unlocks", async () => {
    status = locked;
    desktop = { available: true, paired: false };
    await render();
    await click(desktopButton()!);
    expect(container.querySelector("[aria-label='Pairing code']")?.textContent).toBe("042137");

    desktop = { available: true, paired: true, outcome: "paired" };
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, DESKTOP_POLL_MS + 50));
    });
    await settle();
    expect(requests).toContainEqual({ type: "desktopUnlock", profileId: "p1" });
    expect(container.querySelector("input[type=search]")).not.toBeNull();
  });

  it("cancels a pairing", async () => {
    status = locked;
    desktop = { available: true, paired: false };
    await render();
    await click(desktopButton()!);
    await click(button("Cancel pairing"));
    expect(requests.at(-1)).toEqual({ type: "desktopPairCancel" });
    expect(container.querySelector("[aria-label='Pairing code']")).toBeNull();
    expect(desktopButton()).toBeDefined();
  });

  it("says why a pairing failed", async () => {
    status = locked;
    desktop = { available: true, paired: false, outcome: "refused" };
    await render();
    expect(container.textContent).toContain("didn't confirm the pairing");
  });

  it("forgets the pairing from the settings", async () => {
    desktop = { available: true, paired: true };
    await render();
    await click(button("Desktop app"));
    await click(button("Forget desktop pairing"));
    expect(requests.at(-1)).toEqual({ type: "desktopForget" });
    expect(container.textContent).toContain("Not paired.");
  });
});

describe("captured login", () => {
  it("offers the login captured on a page, never asking for its password", async () => {
    pending = { kind: "save", host: "example.com", username: "me" };
    await render();
    const section = container.querySelector<HTMLElement>("section[aria-label='Captured login']")!;
    expect(section.textContent).toContain("Save the login for example.com as me?");

    await click(button("Save", section));

    expect(requests.filter((request) => request.type.endsWith("Pending"))).toEqual([
      { type: "savePending" },
    ]);
    expect(container.querySelector("section[aria-label='Captured login']")).toBeNull();
  });

  it("updates the matching login it names, or lets the capture go", async () => {
    pending = {
      kind: "update",
      recordId: "mail",
      title: "Mail",
      host: "example.com",
      username: "me",
    };
    await render();
    const section = () =>
      container.querySelector<HTMLElement>("section[aria-label='Captured login']");
    expect(section()?.textContent).toContain("Update the password of Mail as me?");
    await click(button("Update", section()!));
    expect(requests.at(-1)).toEqual({ type: "savePending", recordId: "mail" });

    act(() => root.unmount());
    root = createRoot(container);
    await render();
    await click(button("Not now", section()!));
    expect(requests.at(-1)).toEqual({ type: "dismissPending" });
    expect(section()).toBeNull();
  });

  it("asks which login to update when several match the captured one", async () => {
    pending = {
      kind: "choose",
      logins: [
        { recordId: "alt", title: "Alt mail" },
        { recordId: "mail", title: "Mail", username: "me" },
      ],
      host: "example.com",
      username: "",
    };
    await render();
    const section = container.querySelector<HTMLElement>("section[aria-label='Captured login']")!;
    expect(section.textContent).toContain("Update the password of which login for example.com?");
    expect(button("Update", section).disabled).toBe(true);

    const select = section.querySelector("select")!;
    await act(async () => {
      select.value = "alt";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(button("Update", section));
    expect(requests.at(-1)).toEqual({ type: "savePending", recordId: "alt" });
  });

  it("shows nothing when no login waits", async () => {
    await render();
    expect(container.querySelector("section[aria-label='Captured login']")).toBeNull();
  });
});

describe("Touch ID", () => {
  const WEB = "https://vault.example.com";
  let prfOutput: Uint8Array;

  beforeEach(() => {
    vi.stubEnv("VITE_WEB_ORIGIN", WEB);
    vi.stubEnv("VITE_BROWSER", "chrome");
    vi.mocked(verifyWebApp).mockResolvedValue({ status: "verified", tag: "v1" });
    prfOutput = new Uint8Array([9, 9, 9]);
    vi.mocked(getPrfOutput).mockReset();
    vi.mocked(createPrfCredential).mockReset();
    vi.mocked(getPrfOutput).mockImplementation(async () => ({
      prfOutput: prfOutput.buffer as ArrayBuffer,
    }));
    vi.mocked(createPrfCredential).mockImplementation(async () => ({
      credentialId: "Y3JlZA==",
      prfSalt: "c2FsdA==",
      prfOutput: prfOutput.buffer as ArrayBuffer,
    }));
    const stubbed = globalThis.chrome as unknown as Record<string, unknown>;
    stubbed.windows = { create: vi.fn(async () => ({})) };
    stubbed.runtime = { getURL: (path: string) => `chrome-extension://id/${path}` };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    window.location.hash = "";
  });

  it("unlocks in the popup: the prompt's inputs from the background, the PRF output to the host, wiped here", async () => {
    status = { ...locked, biometric: true };
    await render();

    await click(button("Unlock with Touch ID"));

    expect(chrome.permissions.request).toHaveBeenCalledWith({
      origins: [WEB, ...RELEASE_ORIGINS].map((origin) => `${origin}/*`),
    });
    expect(getPrfOutput).toHaveBeenCalledWith(
      { credentialId: "Y3JlZA==", prfSalt: "c2FsdA==" },
      { rpId: "vault.example.com" },
    );
    expect(requests).toContainEqual({
      type: "biometricUnlock",
      profileId: "p1",
      prfOutput: "CQkJ",
    });
    expect(prfOutput.every((b) => b === 0)).toBe(true);
    expect(container.querySelector("input[type='search']")).not.toBeNull();
  });

  it("signs the device login's challenge with the same prompt and sends the assertion along", async () => {
    deviceLogin = { challenge: "AQID", twoFactor: false };
    const assertion = { authenticatorData: "YQ==", clientDataJSON: "Yg==", signature: "Yw==" };
    vi.mocked(getPrfOutput).mockImplementation(async () => ({
      prfOutput: prfOutput.buffer as ArrayBuffer,
      assertion,
    }));
    status = { ...locked, biometric: true };
    await render();

    await click(button("Unlock with Touch ID"));

    expect(getPrfOutput).toHaveBeenCalledWith(
      { credentialId: "Y3JlZA==", prfSalt: "c2FsdA==" },
      { rpId: "vault.example.com", challenge: new Uint8Array([1, 2, 3]) },
    );
    expect(requests).toContainEqual({
      type: "biometricUnlock",
      profileId: "p1",
      prfOutput: "CQkJ",
      assertion,
    });
    expect(container.querySelector("input[type='search']")).not.toBeNull();
  });

  it("asks for the two-factor code when the device login wants one, then prompts again with it", async () => {
    deviceLogin = { challenge: "AQID", twoFactor: true };
    status = { ...locked, biometric: true };
    await render();

    await click(button("Unlock with Touch ID"));
    expect(container.textContent).toContain("Enter the code from your authenticator app.");
    expect(container.textContent).not.toContain("Touch ID didn't unlock");

    type("Two-factor code", "123456");
    await click(button("Unlock with Touch ID"));

    expect(requests).toContainEqual(
      expect.objectContaining({
        type: "biometricUnlock",
        profileId: "p1",
        secondFactorCode: "123456",
      }),
    );
    expect(container.querySelector("input[type='search']")).not.toBeNull();
  });

  it("asks for the code in the popout window too", async () => {
    deviceLogin = { challenge: "AQID", twoFactor: true };
    window.location.hash = "#biometric:unlock:p1";
    status = { ...locked, biometric: true };
    await render();

    await click(button("Unlock with Touch ID"));
    expect(container.textContent).toContain("Enter the code from your authenticator app.");
    expect(window.close).not.toHaveBeenCalled();

    type("Two-factor code", "000000");
    await click(button("Unlock with Touch ID"));
    expect(container.textContent).toContain("That code didn't work.");

    type("Two-factor code", "123456");
    await click(button("Unlock with Touch ID"));
    expect(requests.at(-1)).toMatchObject({ secondFactorCode: "123456" });
    expect(window.close).toHaveBeenCalled();
  });

  it("warns and offers no Touch ID unlock when the web app differs from its release", async () => {
    vi.mocked(verifyWebApp).mockResolvedValue({ status: "mismatch", message: "sw.js differs" });
    status = { ...locked, biometric: true };
    await render();

    expect(container.textContent).toContain("does not match its published release");
    expect(verifyWebApp).toHaveBeenCalledWith(WEB);
    expect(() => button("Unlock with Touch ID")).toThrow();
  });

  it("refuses the Touch ID prompt in the popout window when the web app differs", async () => {
    vi.mocked(verifyWebApp).mockResolvedValue({ status: "mismatch", message: "sw.js differs" });
    window.location.hash = "#biometric:unlock:p1";
    status = { ...locked, biometric: true };
    await render();

    await click(button("Unlock with Touch ID"));

    expect(getPrfOutput).not.toHaveBeenCalled();
    expect(steps).not.toContain("biometricUnlock");
    expect(container.textContent).toContain("Touch ID didn't unlock");
  });

  it("doesn't check on open without the host permissions: only a click may ask for them", async () => {
    vi.mocked(verifyWebApp).mockResolvedValue({ status: "mismatch", message: "sw.js differs" });
    vi.mocked(verifyWebApp).mockClear();
    permitted = false;
    status = { ...locked, biometric: true };
    await render();

    expect(verifyWebApp).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("does not match");
    expect(button("Unlock with Touch ID")).toBeDefined();
  });

  it("goes on when the web app can't be reached to check it", async () => {
    vi.mocked(verifyWebApp).mockResolvedValue({ status: "unavailable", message: "offline" });
    status = { ...locked, biometric: true };
    await render();
    expect(container.textContent).not.toContain("does not match");

    await click(button("Unlock with Touch ID"));

    expect(steps).toContain("biometricUnlock");
  });

  it("says so when Touch ID didn't unlock", async () => {
    status = { ...locked, biometric: true };
    vi.mocked(getPrfOutput).mockRejectedValue(new Error("NotAllowedError"));
    await render();

    await click(button("Unlock with Touch ID"));

    expect(container.textContent).toContain("Touch ID didn't unlock");
    expect(steps).not.toContain("biometricUnlock");
  });

  it("offers no Touch ID without an enrollment, or in a build without the web app", async () => {
    status = locked;
    await render();
    expect(() => button("Unlock with Touch ID")).toThrow();

    act(() => root.unmount());
    root = createRoot(container);
    status = { ...locked, biometric: true };
    vi.stubEnv("VITE_WEB_ORIGIN", "");
    await render();
    expect(() => button("Unlock with Touch ID")).toThrow();
  });

  it("prompts in a popout window on Firefox, whose popup closes at the prompt", async () => {
    vi.stubEnv("VITE_BROWSER", "firefox");
    status = { ...locked, biometric: true };
    await render();

    await click(button("Unlock with Touch ID"));

    expect(chrome.windows.create).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "chrome-extension://id/popup/index.html#biometric:unlock:p1",
        type: "popup",
      }),
    );
    expect(window.close).toHaveBeenCalled();
    expect(getPrfOutput).not.toHaveBeenCalled();
  });

  it("unlocks from the popout window on a click and closes it", async () => {
    window.location.hash = "#biometric:unlock:p1";
    status = { ...locked, biometric: true };
    await render();

    await click(button("Unlock with Touch ID"));

    expect(requests).toContainEqual(
      expect.objectContaining({ type: "biometricUnlock", profileId: "p1" }),
    );
    expect(window.close).toHaveBeenCalled();
  });

  it("sets Touch ID up for the open profile and removes it again", async () => {
    await render();
    await click(button("Touch ID"));

    await click(button("Set up Touch ID"));

    expect(createPrfCredential).toHaveBeenCalledWith({
      rpName: "Lutrel",
      userName: "Me",
      rpId: "vault.example.com",
    });
    expect(requests.at(-1)).toEqual({
      type: "enrollBiometric",
      credentialId: "Y3JlZA==",
      prfSalt: "c2FsdA==",
      prfOutput: "CQkJ",
    });
    expect(prfOutput.every((b) => b === 0)).toBe(true);
    expect(container.textContent).toContain("Without a server session");

    await click(button("Remove Touch ID unlock"));

    expect(requests.at(-1)).toEqual({ type: "removeBiometric" });
    expect(button("Set up Touch ID")).toBeDefined();
  });

  it("hands the credential's public key to the host for the device login", async () => {
    vi.mocked(createPrfCredential).mockImplementation(async () => ({
      credentialId: "Y3JlZA==",
      prfSalt: "c2FsdA==",
      prfOutput: prfOutput.buffer as ArrayBuffer,
      devicePublicKey: { publicKey: "a2V5", algorithm: -7 },
    }));
    await render();
    await click(button("Touch ID"));

    await click(button("Set up Touch ID"));

    expect(requests.at(-1)).toEqual({
      type: "enrollBiometric",
      credentialId: "Y3JlZA==",
      prfSalt: "c2FsdA==",
      prfOutput: "CQkJ",
      publicKey: "a2V5",
      algorithm: -7,
    });
  });

  it("says when Touch ID also signs in to the server", async () => {
    status = { ...open, biometric: true, biometricLogin: true };
    await render();
    await click(button("Touch ID"));
    expect(container.textContent).toContain("and signs in to the server");
  });

  it("sets Touch ID up in the popout window on Firefox", async () => {
    vi.stubEnv("VITE_BROWSER", "firefox");
    await render();
    await click(button("Touch ID"));

    await click(button("Set up Touch ID"));

    expect(chrome.windows.create).toHaveBeenCalledWith(
      expect.objectContaining({ url: "chrome-extension://id/popup/index.html#biometric:enroll" }),
    );
    expect(createPrfCredential).not.toHaveBeenCalled();
  });
});

describe("sign-in with a secret key", () => {
  const signIns = () => requests.filter((r) => r.type === "signIn");

  async function openSignIn(email: string, stored = false) {
    status = locked;
    vi.mocked(askBackground).mockImplementation(async (request) => {
      requests.push(request);
      if (request.type === "secretKeyStored") return { status, secretKeyStored: stored };
      return request.type === "signIn" ? { status, error: "credentials" } : answer(request);
    });
    await render();
    await click(button("Sign in to another account"));
    type("Email", email);
    // The profile's unlock form has a password field too: the sign-in's is the last one.
    const fields = container.querySelectorAll<HTMLInputElement>("input[type=password]");
    const password = fields[fields.length - 1]!;
    act(() => {
      Reflect.set(HTMLInputElement.prototype, "value", "hunter2hunter2", password);
      password.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
  }

  const submit = () => click(button("Sign in"));
  const alert = () => container.querySelector("[role=alert]")?.textContent;

  it("sends none for an empty field and hints at the key", async () => {
    await openSignIn("new@example.com");
    await submit();
    expect(signIns()).toEqual([expect.objectContaining({ secretKey: null })]);
    expect(alert()).toBe(
      "Email, password or secret key is wrong. If your account uses a secret key, enter it.",
    );
  });

  it("fills email and key from a pasted setup code", async () => {
    await openSignIn("");
    const secretKey = generateSecretKey();
    type("Secret key", encodeSetupCode("alice@example.com", secretKey));
    await submit();
    expect(signIns()).toEqual([
      expect.objectContaining({
        email: "alice@example.com",
        secretKey: formatSecretKey(secretKey),
      }),
    ]);
  });

  it("sends nothing for a typo", async () => {
    await openSignIn("new@example.com");
    type("Secret key", "L1-nope");
    await submit();
    expect(signIns()).toEqual([]);
    expect(container.textContent).toContain("That's not a valid secret key.");
  });

  it("leaves a stored key to the host, or sends none when asked to", async () => {
    await openSignIn("me@example.com", true);
    expect(container.textContent).toContain("Stored secret key");
    await submit();
    expect(signIns().at(-1)).toHaveProperty("secretKey", undefined);
    expect(alert()).toBe("Email, password or secret key is wrong.");

    await click(button("Sign in without a secret key"));
    await submit();
    expect(signIns().at(-1)).toHaveProperty("secretKey", null);
  });
});
