import { SessionContext, ShortcutProvider } from "@repo/client";
import type { DecryptedRecord } from "@repo/schema";
import { invoke } from "@tauri-apps/api/core";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QUICK_ACCESS_BLUR_EVENT } from "@/lib/desktop-shell";
import { act, renderWithProviders, screen } from "@/test/render";
import QuickAccess from "./QuickAccess";
import { QUICK_ACCESS_LIMIT, quickAccessResults } from "./quick-access-results";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
const copy = vi.hoisted(() => vi.fn(async (_value: string) => true));
vi.mock("@/lib/clipboard", () => ({ useHandOffCopySecret: () => copy }));
const records = vi.hoisted(() => ({ value: [] as DecryptedRecord[], ready: true }));
vi.mock("@repo/client/src/providers/RecordsProvider", () => ({
  useRecordsContext: () => ({ records: records.value, ready: records.ready }),
}));
vi.mock("@repo/client/src/hooks/use-totp", async (importActual) => ({
  ...(await importActual<object>()),
  useTotp: (secret?: string) => ({
    token: secret === "otpauth-github" ? "246810" : undefined,
    isInvalid: false,
  }),
}));
// The unlock has its own test (features/auth/quick-unlock); here only its busy signal matters.
vi.mock("@/features/auth", () => ({
  QuickUnlock: ({ onBusyChange }: { onBusyChange: (busy: boolean) => void }) => (
    <button type="button" onClick={() => onBusyChange(true)}>
      Unlock with Touch ID
    </button>
  ),
}));

type Session = ComponentProps<typeof SessionContext.Provider>["value"];

function login(title: string, fields: Record<string, unknown> = {}): DecryptedRecord {
  return {
    recordId: `id-${title}`,
    vaultId: "vault",
    version: 1,
    clientUpdatedAt: "2026-01-01T00:00:00Z",
    created_at: null,
    firstCreatedAt: null,
    type: "login",
    title,
    ...fields,
  } as DecryptedRecord;
}

const GITHUB = login("GitHub", {
  username: "linpark",
  password: "gh-secret-pw",
  totp: "otpauth-github",
  websites: [{ value: "https://github.com/login" }],
});
const GITLAB = login("GitLab", { username: "lin@gitlab", password: "gl-secret-pw" });
const NOTE = { ...login("GitHub recovery codes"), type: "note" } as DecryptedRecord;

function renderPanel(vaultUnlocked = true) {
  const ui = (unlocked: boolean) => (
    <SessionContext.Provider value={{ vaultUnlocked: unlocked } as Session}>
      <ShortcutProvider>
        <QuickAccess />
      </ShortcutProvider>
    </SessionContext.Provider>
  );
  const view = renderWithProviders(ui(vaultUnlocked));
  return { ...view, unlock: () => view.rerender(ui(true)) };
}

const calls = (name: string) =>
  vi.mocked(invoke).mock.calls.filter(([command]) => command === name);
const closed = () => calls("quick_access_close");

beforeEach(() => {
  records.value = [GITLAB, NOTE, GITHUB];
  records.ready = true;
});

describe("quick access results", () => {
  it("lists logins only, A to Z, title matches first", () => {
    expect(quickAccessResults(records.value, "").map((r) => r.title)).toEqual(["GitHub", "GitLab"]);
    expect(quickAccessResults(records.value, "lin@").map((r) => r.title)).toEqual(["GitLab"]);
    const many = Array.from({ length: QUICK_ACCESS_LIMIT + 5 }, (_, i) => login(`Site ${i}`));
    expect(quickAccessResults(many, "site")).toHaveLength(QUICK_ACCESS_LIMIT);
  });
});

describe("quick access panel", () => {
  it("has the shell show it only once the logins are in, so it never flashes an empty list", () => {
    records.ready = false;
    const { unlock } = renderPanel();
    expect(calls("quick_access_ready")).toHaveLength(0);
    records.ready = true;
    unlock();
    expect(calls("quick_access_ready")).toHaveLength(1);
  });

  it("locked, it shows the unlock at once", () => {
    records.ready = false;
    renderPanel(false);
    expect(calls("quick_access_ready")).toHaveLength(1);
  });

  it("shows title and username, never a password or one-time code", async () => {
    renderPanel();
    const field = screen.getByRole("combobox", { name: "Search logins" });
    expect(field).toHaveFocus();
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["GitHublinpark", "GitLablin@gitlab"]);
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    const text = document.body.textContent ?? "";
    for (const secret of ["gh-secret-pw", "gl-secret-pw", "246810", "otpauth-github"]) {
      expect(text).not.toContain(secret);
    }

    await userEvent.type(field, "lab");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["GitLablin@gitlab"]);
  });

  it("Enter copies the selected login's password and closes", async () => {
    renderPanel();
    await userEvent.keyboard("{ArrowDown}{Enter}");
    expect(copy).toHaveBeenCalledWith("gl-secret-pw");
    expect(closed()).toHaveLength(1);
  });

  it("Cmd+U copies the username, Cmd+T the one-time code", async () => {
    renderPanel();
    await userEvent.keyboard("{Meta>}u{/Meta}");
    expect(copy).toHaveBeenLastCalledWith("linpark");
    await userEvent.keyboard("{Meta>}t{/Meta}");
    expect(copy).toHaveBeenLastCalledWith("246810");
    expect(closed()).toHaveLength(2);
  });

  it("Cmd+O opens the website through the shell", async () => {
    renderPanel();
    await userEvent.keyboard("{Meta>}o{/Meta}");
    expect(invoke).toHaveBeenCalledWith("open_url", { url: "https://github.com/login" });
    expect(closed()).toHaveLength(1);
  });

  it("says what is missing and stays open", async () => {
    renderPanel();
    await userEvent.keyboard("{ArrowDown}{Meta>}t{/Meta}");
    expect(screen.getByRole("alert")).toHaveTextContent("This login has no one-time code.");
    await userEvent.keyboard("{Meta>}o{/Meta}");
    expect(screen.getByRole("alert")).toHaveTextContent("This login has no website to open.");
    expect(copy).not.toHaveBeenCalled();
    expect(closed()).toHaveLength(0);
  });

  it("a failed copy keeps the panel open", async () => {
    copy.mockResolvedValueOnce(false);
    renderPanel();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't copy to the clipboard.");
    expect(closed()).toHaveLength(0);
  });

  it("Esc and focus loss close it", async () => {
    renderPanel();
    await userEvent.keyboard("{Escape}");
    expect(closed()).toHaveLength(1);
    act(() => void window.dispatchEvent(new Event(QUICK_ACCESS_BLUR_EVENT)));
    expect(closed()).toHaveLength(2);
  });

  it("a locked vault shows the unlock first, then the search without another shortcut", async () => {
    const { unlock } = renderPanel(false);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Unlock with Touch ID" }));
    // The Touch ID prompt takes the focus: that blur must not close the panel.
    act(() => void window.dispatchEvent(new Event(QUICK_ACCESS_BLUR_EVENT)));
    expect(closed()).toHaveLength(0);

    unlock();
    expect(screen.getByRole("combobox", { name: "Search logins" })).toBeInTheDocument();
    expect(screen.getAllByRole("option")).toHaveLength(2);
  });
});
