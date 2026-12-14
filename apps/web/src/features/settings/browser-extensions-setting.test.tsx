import type { LocalProfile } from "@repo/store";
import { invoke } from "@tauri-apps/api/core";
import { act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NATIVE_PAIRING_END_EVENT, type PairedExtension } from "@/lib/desktop-shell";
import { createFakeStore, profileEntry } from "@/test/fake-store";
import { renderWithProviders, screen } from "@/test/render";
import { BrowserExtensionsSetting } from "./BrowserExtensionsSetting";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const store = createFakeStore();
vi.mock("@repo/client/src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store,
}));

const ALICE: LocalProfile = {
  profileId: "profile-alice",
  mode: "local",
  email: null,
  userId: null,
};

const FIREFOX: PairedExtension = {
  key: "a2V5",
  profileId: ALICE.profileId,
  browser: "firefox",
  pairedAt: 1_765_000_000,
};

let paired: PairedExtension[] = [];

beforeEach(() => {
  paired = [FIREFOX];
  Object.assign(store, { profiles: [profileEntry(ALICE)], profile: ALICE });
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation((async (command: string, args: { key?: string }) => {
    if (command === "native_pairings_list") return paired;
    if (command === "native_pairing_revoke") paired = paired.filter((p) => p.key !== args.key);
    return undefined;
  }) as typeof invoke);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Settings → Security, browser extensions", () => {
  it("is not shown in a browser", () => {
    renderWithProviders(<BrowserExtensionsSetting />);
    expect(screen.queryByText("Browser extensions")).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("lists the profile's paired extensions and revokes one", async () => {
    vi.stubGlobal("isTauri", true);
    renderWithProviders(<BrowserExtensionsSetting />);
    expect(await screen.findByText("Firefox extension")).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("native_pairings_list", { profileId: "profile-alice" });
    await userEvent.click(screen.getByRole("button", { name: "Remove the Firefox extension" }));
    expect(invoke).toHaveBeenCalledWith("native_pairing_revoke", {
      profileId: "profile-alice",
      key: "a2V5",
    });
    expect(await screen.findByText("No extension paired")).toBeTruthy();
  });

  it("refreshes when a pairing ends", async () => {
    vi.stubGlobal("isTauri", true);
    paired = [];
    renderWithProviders(<BrowserExtensionsSetting />);
    expect(await screen.findByText("No extension paired")).toBeTruthy();
    paired = [{ ...FIREFOX, browser: "chrome" }];
    act(() => {
      window.dispatchEvent(
        new CustomEvent(NATIVE_PAIRING_END_EVENT, { detail: { pairing: "p1" } }),
      );
    });
    expect(await screen.findByText("Chrome extension")).toBeTruthy();
  });
});
