import { toast } from "@repo/ui";
import { invoke } from "@tauri-apps/api/core";
import { act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NATIVE_PAIRING_END_EVENT, NATIVE_PAIRING_EVENT } from "@/lib/desktop-shell";
import { renderWithProviders, screen } from "@/test/render";
import { DesktopExtensionPairing } from "./DesktopExtensionPairing";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@repo/ui", async (importActual) => ({
  ...(await importActual<object>()),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));

const dispatch = (event: string, detail: object) =>
  act(() => {
    window.dispatchEvent(new CustomEvent(event, { detail }));
  });

const request = () => dispatch(NATIVE_PAIRING_EVENT, { pairing: "p1", browser: "firefox" });

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
});

describe("desktop app, pairing the browser extension", () => {
  it("shows nothing until the shell asks", () => {
    renderWithProviders(<DesktopExtensionPairing />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("sends the typed code to the shell, which runs Touch ID", async () => {
    vi.mocked(invoke).mockResolvedValue(undefined);
    renderWithProviders(<DesktopExtensionPairing />);
    request();
    expect(await screen.findByText("Pair the Firefox extension?")).toBeTruthy();
    const pair = screen.getByRole("button", { name: "Pair with Touch ID" });
    expect((pair as HTMLButtonElement).disabled).toBe(true);
    await userEvent.type(screen.getByLabelText("Code from the extension"), "12a3456");
    await userEvent.click(pair);
    expect(invoke).toHaveBeenCalledWith("native_pairing_confirm", {
      pairing: "p1",
      code: "123456",
    });
    expect(toast.success).toHaveBeenCalledWith("Firefox extension paired");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("says nothing was paired when the codes differ", async () => {
    vi.mocked(invoke).mockRejectedValue("code_mismatch");
    renderWithProviders(<DesktopExtensionPairing />);
    request();
    await userEvent.type(await screen.findByLabelText("Code from the extension"), "000000");
    await userEvent.click(screen.getByRole("button", { name: "Pair with Touch ID" }));
    expect(toast.error).toHaveBeenCalledWith(
      "The codes don't match. Nothing was paired: start again in the extension.",
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("cancels the pairing in the shell when the sheet closes", async () => {
    vi.mocked(invoke).mockResolvedValue(undefined);
    renderWithProviders(<DesktopExtensionPairing />);
    request();
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(invoke).toHaveBeenCalledWith("native_pairing_cancel", { pairing: "p1" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes when the shell ends the pairing (timed out)", async () => {
    renderWithProviders(<DesktopExtensionPairing />);
    request();
    expect(await screen.findByRole("dialog")).toBeTruthy();
    dispatch(NATIVE_PAIRING_END_EVENT, { pairing: "other" });
    expect(screen.queryByRole("dialog")).toBeTruthy();
    dispatch(NATIVE_PAIRING_END_EVENT, { pairing: "p1" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
