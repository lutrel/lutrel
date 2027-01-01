import { Button } from "@repo/ui/components/Button";
import type { ReactNode } from "react";

/** A destructive action's confirm, inline: a dialog would be clipped by a popup shorter than it. */
export function ConfirmBox({
  label,
  confirm,
  busy = false,
  onCancel,
  onConfirm,
  children,
}: {
  label: string;
  confirm: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  children: ReactNode;
}) {
  return (
    <div
      role="alertdialog"
      aria-label={label}
      className="flex flex-col gap-2 rounded-xl border border-destructive/30 p-3 text-sm"
    >
      <p>{children}</p>
      <div className="flex justify-end gap-2">
        {/* The focus also scrolls a confirm opened at the end of a long list into view. */}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={onCancel}
          autoFocus
        >
          Cancel
        </Button>
        <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={onConfirm}>
          {confirm}
        </Button>
      </div>
    </div>
  );
}
