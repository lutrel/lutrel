import { clearPreferenceCache, flushClipboardClear, PREF_KEYS } from "@repo/client";
import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCopySecret, useHandOffCopySecret } from "@/lib/clipboard";
import { renderWithProviders, screen } from "@/test/render";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined);

function Copier({ value = "hunter2" }: { value?: string }) {
  const copy = useCopySecret();
  return (
    <button type="button" onClick={() => void copy(value)}>
      copy
    </button>
  );
}

async function copy(value?: string) {
  renderWithProviders(<Copier value={value} />);
  screen.getByRole("button", { name: "copy" }).click();
  await vi.advanceTimersByTimeAsync(0);
}

describe("useCopySecret", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    clearPreferenceCache();
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });

  afterEach(async () => {
    await flushClipboardClear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    writeText.mockClear();
    vi.mocked(invoke).mockReset();
  });

  it("writes the value and clears it after the configured delay", async () => {
    localStorage.setItem(PREF_KEYS.clipboardClearSeconds, JSON.stringify(15));

    await copy();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("hunter2");

    await vi.advanceTimersByTimeAsync(15_000);
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenLastCalledWith("");
  });

  it("never clears when the preference is 0", async () => {
    localStorage.setItem(PREF_KEYS.clipboardClearSeconds, JSON.stringify(0));

    await copy();
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(writeText).toHaveBeenCalledExactlyOnceWith("hunter2");
  });

  it("drops the clear once the user copies something in the page", async () => {
    localStorage.setItem(PREF_KEYS.clipboardClearSeconds, JSON.stringify(15));

    await copy();
    document.dispatchEvent(new Event("copy"));
    await vi.advanceTimersByTimeAsync(15_000);

    expect(writeText).toHaveBeenCalledExactlyOnceWith("hunter2");
  });

  it("does nothing for an empty value", async () => {
    localStorage.setItem(PREF_KEYS.clipboardClearSeconds, JSON.stringify(15));

    await copy("");
    await vi.advanceTimersByTimeAsync(15_000);

    expect(writeText).not.toHaveBeenCalled();
  });

  // WebKit refuses writeText while another app is in front, so the shell clears the pasteboard; the change
  // count it read right after the copy keeps it from clearing what another app copied since.
  it("clears through the desktop app, which needs no focus", async () => {
    localStorage.setItem(PREF_KEYS.clipboardClearSeconds, JSON.stringify(15));
    vi.stubGlobal("isTauri", true);
    vi.mocked(invoke).mockImplementation(async (command) =>
      command === "clipboard_change_count" ? 7 : true,
    );

    await copy();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("hunter2");
    expect(invoke).toHaveBeenCalledWith("clipboard_change_count");

    await vi.advanceTimersByTimeAsync(15_000);
    expect(invoke).toHaveBeenCalledWith("clipboard_clear", { changeCount: 7 });
    expect(writeText).toHaveBeenCalledOnce();
  });

  it("clears through the page in the desktop app when the change count is unknown", async () => {
    localStorage.setItem(PREF_KEYS.clipboardClearSeconds, JSON.stringify(15));
    vi.stubGlobal("isTauri", true);
    vi.mocked(invoke).mockRejectedValue(new Error("no shell"));

    await copy();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(writeText).toHaveBeenLastCalledWith("");
    expect(invoke).not.toHaveBeenCalledWith("clipboard_clear", expect.anything());
  });
});

describe("useHandOffCopySecret (desktop quick access)", () => {
  function HandOff({ value }: { value?: string }) {
    const copy = useHandOffCopySecret();
    return (
      <button type="button" onClick={() => void copy(value).then((ok) => result.push(ok))}>
        copy
      </button>
    );
  }
  let result: boolean[] = [];

  async function handOff(value?: string) {
    const { unmount } = renderWithProviders(<HandOff value={value} />);
    screen.getByRole("button", { name: "copy" }).click();
    await vi.advanceTimersByTimeAsync(0);
    unmount();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    result = [];
    localStorage.clear();
    clearPreferenceCache();
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    writeText.mockClear();
    vi.mocked(invoke).mockReset();
  });

  it("copies and leaves the clear to the shell, the page keeps no timer", async () => {
    localStorage.setItem(PREF_KEYS.clipboardClearSeconds, JSON.stringify(15));
    vi.mocked(invoke).mockResolvedValue(undefined);

    await handOff("hunter2");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("hunter2");
    expect(invoke).toHaveBeenCalledExactlyOnceWith("clipboard_clear_after", { seconds: 15 });
    expect(result).toEqual([true]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it("schedules nothing when the auto-clear is off", async () => {
    localStorage.setItem(PREF_KEYS.clipboardClearSeconds, JSON.stringify(0));
    await handOff("hunter2");
    expect(writeText).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("reports a failed copy and schedules nothing", async () => {
    writeText.mockRejectedValueOnce(new Error("denied"));
    await handOff("hunter2");
    await handOff(undefined);
    expect(result).toEqual([false, false]);
    expect(invoke).not.toHaveBeenCalled();
  });
});
