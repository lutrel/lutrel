import { ERROR_REPORTS_HINT, useErrorReports } from "@repo/client";
import { toast } from "@repo/ui";
import { Button } from "@repo/ui/components/Button";
import { useIsMobile } from "@repo/ui/hooks/use-is-mobile";
import { useState } from "react";
import { webClipboard } from "@/lib/clipboard";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow, SettingsSwitch, useSettingsButtonSize } from "./SettingsRow";

export function ErrorReportsSettings() {
  const isMobile = useIsMobile();
  const buttonSize = useSettingsButtonSize();
  const { enabled, setEnabled, unsent, clearUnsent } = useErrorReports();
  const [shown, setShown] = useState(false);

  async function copy() {
    try {
      await webClipboard.write(JSON.stringify(unsent, null, 2));
      toast.success("Reports copied");
    } catch {
      toast.error("Couldn't copy the reports");
    }
  }

  return (
    <SettingsGroup label="Error reports" footnote={isMobile ? ERROR_REPORTS_HINT : undefined}>
      <SettingsRow
        label="Send error reports"
        hint={isMobile ? undefined : ERROR_REPORTS_HINT}
        control={<SettingsSwitch checked={enabled} onCheckedChange={setEnabled} />}
      />
      {unsent.length > 0 && (
        <SettingsRow
          label="Unsent reports"
          hint={`${unsent.length} kept on this device`}
          control={
            <>
              <Button
                variant="outline"
                size={buttonSize}
                aria-expanded={shown}
                onClick={() => setShown(!shown)}
              >
                {shown ? "Hide" : "View"}
              </Button>
              <Button variant="outline" size={buttonSize} onClick={() => void copy()}>
                Copy
              </Button>
              <Button variant="outline" size={buttonSize} onClick={clearUnsent}>
                Delete
              </Button>
            </>
          }
        />
      )}
      {shown && unsent.length > 0 && (
        <pre className="max-h-80 overflow-auto px-5 py-3 font-mono text-xs">
          {JSON.stringify(unsent, null, 2)}
        </pre>
      )}
    </SettingsGroup>
  );
}
