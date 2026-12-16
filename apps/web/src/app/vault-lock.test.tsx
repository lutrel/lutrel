import { SessionContext, ShortcutProvider } from "@repo/client";
import { act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DESKTOP_LOCK_EVENT,
  DESKTOP_QUIT_EVENT,
  DESKTOP_SESSION_STORED_EVENT,
} from "@/lib/desktop-shell";
import { renderWithProviders, screen } from "@/test/render";
import Routes from "./routes";

const lockVault = vi.hoisted(() => vi.fn(async () => undefined));
const quit = vi.hoisted(() => ({ order: [] as string[] }));
vi.mock("@repo/client", async (importActual) => ({
  ...(await importActual<object>()),
  flushClipboardClear: async () => {
    await Promise.resolve();
    quit.order.push("flush");
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string) => {
    quit.order.push(command);
  }),
}));
vi.mock("@/hooks/use-lock-vault", () => ({ useLockVault: () => lockVault }));

vi.mock("@/features/settings", () => ({ default: () => <p>settings page</p> }));
vi.mock("@/features/records", () => ({ default: () => <p>records page</p> }));
vi.mock("@/features/auth", () => ({ default: () => <p>auth page</p> }));

type Session = ComponentProps<typeof SessionContext.Provider>["value"];

function renderApp(
  vaultUnlocked: boolean,
  mode: Session["mode"] = vaultUnlocked ? "online" : undefined,
) {
  const session = { vaultUnlocked, mode, networkOffline: false } as Session;
  renderWithProviders(
    <SessionContext.Provider value={session}>
      <ShortcutProvider>
        <Routes />
      </ShortcutProvider>
    </SessionContext.Provider>,
  );
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/settings/security");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("vault lock", () => {
  describe("idle", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
    });

    it("locks on a settings route", async () => {
      localStorage.setItem("lutrel-auto-lock", "1");
      renderApp(true);
      expect(await screen.findByText("settings page")).toBeTruthy();

      act(() => {
        vi.advanceTimersByTime(MINUTE - SECOND);
      });
      expect(lockVault).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(SECOND);
      });
      expect(lockVault).toHaveBeenCalledTimes(1);
    });

    it.each(["abc", '"5"', "-1", "7", "null"])(
      "locks after the default when the stored timeout is %s",
      async (stored) => {
        localStorage.setItem("lutrel-auto-lock", stored);
        renderApp(true);
        await screen.findByText("settings page");

        act(() => {
          vi.advanceTimersByTime(15 * MINUTE - SECOND);
        });
        expect(lockVault).not.toHaveBeenCalled();
        act(() => {
          vi.advanceTimersByTime(SECOND);
        });
        expect(lockVault).toHaveBeenCalledTimes(1);
      },
    );

    it("does not run while the vault is locked", async () => {
      localStorage.setItem("lutrel-auto-lock", "1");
      renderApp(false);
      await screen.findByText("settings page");

      act(() => {
        vi.advanceTimersByTime(60 * MINUTE);
      });
      expect(lockVault).not.toHaveBeenCalled();
    });
  });

  it("locks when the desktop shell closes its window", async () => {
    renderApp(true);
    await screen.findByText("settings page");

    act(() => {
      window.dispatchEvent(new Event(DESKTOP_LOCK_EVENT));
    });

    expect(lockVault).toHaveBeenCalledTimes(1);
  });

  it("clears a pending copy, then quits, when the desktop shell asks to quit", async () => {
    quit.order.length = 0;
    renderApp(true);
    await screen.findByText("settings page");

    act(() => {
      window.dispatchEvent(new Event(DESKTOP_QUIT_EVENT));
    });

    await vi.waitFor(() => expect(quit.order).toEqual(["flush", "app_quit"]));
    expect(lockVault).not.toHaveBeenCalled();
  });

  it("the lock shortcut locks on a settings route", async () => {
    renderApp(true);
    await screen.findByText("settings page");

    await userEvent.keyboard("{Control>}l{/Control}");

    expect(lockVault).toHaveBeenCalledTimes(1);
  });

  describe("the desktop quick access panel stored a session", () => {
    const reload = vi.fn();
    beforeEach(() => {
      reload.mockClear();
      vi.spyOn(window, "location", "get").mockReturnValue({ reload } as unknown as Location);
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const stored = () =>
      act(() => void window.dispatchEvent(new Event(DESKTOP_SESSION_STORED_EVENT)));

    it("a locked window reloads, so its session restore opens the vault", async () => {
      renderApp(false);
      await screen.findByText("settings page");
      stored();
      expect(reload).toHaveBeenCalledOnce();
    });

    it("an offline window reloads to pick up the panel's server session", async () => {
      renderApp(true, "offline");
      await screen.findByText("settings page");
      stored();
      expect(reload).toHaveBeenCalledOnce();
    });

    it.each(["online", "local"] as const)(
      "an unlocked %s window keeps what it shows",
      async (mode) => {
        renderApp(true, mode);
        await screen.findByText("settings page");
        stored();
        expect(reload).not.toHaveBeenCalled();
      },
    );
  });
});
