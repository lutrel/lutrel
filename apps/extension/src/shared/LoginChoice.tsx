import { fieldClassName } from "@repo/ui/lib/field-styles";
import { cn } from "@repo/ui/lib/utils";
import type { SaveChoice } from "./protocol";
import { choiceLabel } from "./save-offer";

/**
 * Picks the login an update of a captured login without a username goes to. A native select: its
 * list opens outside the save prompt's small iframe, which would clip a popover.
 */
export function LoginChoice({
  logins,
  value,
  onChange,
}: {
  logins: SaveChoice[];
  value: string;
  onChange: (recordId: string) => void;
}) {
  return (
    <select
      aria-label="Login to update"
      className={cn(fieldClassName, "h-8 min-w-0 flex-1 px-2 text-sm")}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="" disabled>
        Choose a login
      </option>
      {logins.map((login) => (
        <option key={login.recordId} value={login.recordId}>
          {choiceLabel(login)}
        </option>
      ))}
    </select>
  );
}
