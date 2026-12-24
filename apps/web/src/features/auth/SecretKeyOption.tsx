import { LINK_SECRET_KEY_OPTION, PENDING_LINK_NOTE } from "@repo/client";
import { Note } from "@repo/ui/components/Note";
import { KeyRoundIcon } from "lucide-react";

/**
 * The secret key step of a link (ADR 0008 D6): preselected, one click to skip. A pending link
 * for the entered email decides it already (D4, Linking), so it shows that instead.
 */
export default function SecretKeyOption({
  checked,
  onCheckedChange,
  pendingLink,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  pendingLink: boolean;
}) {
  if (pendingLink)
    return <Note icon={<KeyRoundIcon className="text-primary-text" />}>{PENDING_LINK_NOTE}</Note>;
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3 has-checked:border-primary">
      <input
        type="checkbox"
        name="secretKey"
        checked={checked}
        onChange={(e) => onCheckedChange(e.target.checked)}
        className="mt-1 accent-primary"
      />
      <span className="flex flex-col gap-0.5 font-medium text-sm">
        {LINK_SECRET_KEY_OPTION.label}
        <span className="font-normal text-muted-foreground text-xs">
          {LINK_SECRET_KEY_OPTION.hint}
        </span>
      </span>
    </label>
  );
}
