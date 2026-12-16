import { type ClipboardAccess, copyToClipboard } from "@repo/client";

/**
 * The popup's clipboard. It only writes: the popup closes on the click that pastes, so the clear
 * runs in the background (an alarm armed with the password → the vault host), see
 * apps/extension/CLAUDE.md.
 */
const popupClipboard = {
  // oxlint-disable-next-line no-restricted-properties -- the one direct write, see copyText
  write: (text: string) => navigator.clipboard.writeText(text),
} satisfies ClipboardAccess;

/** Resolves `false` when there was nothing to copy or the write failed. */
export function copyText(value: string): Promise<boolean> {
  return copyToClipboard(popupClipboard, value, 0);
}
