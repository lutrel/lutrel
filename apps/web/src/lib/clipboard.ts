import {
  CLIPBOARD_CLEAR_PREFERENCE,
  type ClipboardAccess,
  copyToClipboard,
  useChoicePreference,
  useCopyToClipboard,
} from "@repo/client";
import { logError } from "@repo/util";
import { useCallback } from "react";
import {
  clearClipboardAfter,
  clearClipboardIfUnchanged,
  clipboardChangeCount,
  isDesktopShell,
} from "./desktop-shell";

/**
 * The browser's clipboard. Reads only once the user has granted
 * `clipboard-read` (else the auto-clear would raise a paste prompt); without
 * it a copy in the page drops the pending clear instead. A copy in another app
 * can't be seen; the clear's write needs this tab focused, so with the tab left
 * when it fires the clipboard keeps whatever it holds.
 */
export const webClipboard = {
  // The one direct write: everything else copies through `useCopySecret`.
  // oxlint-disable-next-line no-restricted-properties
  write: (text: string) => navigator.clipboard.writeText(text),
  read: async () => {
    try {
      const permission = await navigator.permissions.query({
        name: "clipboard-read" as PermissionName,
      });
      return permission.state === "granted" ? await navigator.clipboard.readText() : undefined;
    } catch {
      return undefined;
    }
  },
  watch: (onChange: () => void) => {
    document.addEventListener("copy", onChange);
    document.addEventListener("cut", onChange);
    return () => {
      document.removeEventListener("copy", onChange);
      document.removeEventListener("cut", onChange);
    };
  },
} satisfies ClipboardAccess;

/** The pasteboard's change count after the last copy; unknown when the shell could not tell. */
let copiedChangeCount: number | undefined;

/**
 * The desktop app: WebKit refuses `writeText` while another app is in front,
 * so the clear goes through the shell, which needs no focus. It clears only
 * while the pasteboard is unchanged since the copy, so another app's copy stays.
 */
export const desktopClipboard = {
  write: async (text: string) => {
    await webClipboard.write(text);
    copiedChangeCount = await clipboardChangeCount().catch(() => undefined);
  },
  watch: webClipboard.watch,
  clear: async () => {
    if (copiedChangeCount === undefined) return webClipboard.write("");
    await clearClipboardIfUnchanged(copiedChangeCount);
  },
} satisfies ClipboardAccess;

/**
 * The desktop quick access panel's copy: its window closes right after, so the auto-clear is the shell's
 * (`clearClipboardAfter`), with the same preference and the same "unless something newer" rule.
 */
export function useHandOffCopySecret() {
  const [clearSeconds] = useChoicePreference(CLIPBOARD_CLEAR_PREFERENCE);
  return useCallback(
    async (value: string | undefined) => {
      if (!(await copyToClipboard(webClipboard, value, 0))) return false;
      if (clearSeconds > 0)
        await clearClipboardAfter(clearSeconds).catch((e: unknown) =>
          logError("Scheduling the clipboard clear failed", e),
        );
      return true;
    },
    [clearSeconds],
  );
}

/** Copies with the user's auto-clear preference; resolves `false` when the copy failed. */
export function useCopySecret() {
  return useCopyToClipboard(isDesktopShell() ? desktopClipboard : webClipboard);
}
