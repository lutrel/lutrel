import { useStore } from "@repo/client";
import { toast } from "@repo/ui";
import { Button } from "@repo/ui/components/Button";
import { logError } from "@repo/util";
import { PuzzleIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  browserName,
  isDesktopShell,
  listPairedExtensions,
  NATIVE_PAIRING_END_EVENT,
  type PairedExtension,
  revokePairedExtension,
} from "@/lib/desktop-shell";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";

const FOOTNOTE =
  "A paired extension unlocks while this vault is open here. Pair from the extension: it shows a code to enter here.";

const pairedDate = (seconds: number) =>
  new Date(seconds * 1000).toLocaleDateString(undefined, { dateStyle: "medium" });

/** Desktop app only: the browser extensions paired with this profile (docs/architecture/native-messaging.md). */
export function BrowserExtensionsSetting() {
  return isDesktopShell() ? <PairedExtensions /> : null;
}

function PairedExtensions() {
  const profileId = useStore().profile?.profileId;
  const [paired, setPaired] = useState<PairedExtension[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!profileId) return;
    try {
      setPaired(await listPairedExtensions(profileId));
    } catch (e) {
      logError("Listing the paired extensions failed", e);
    }
  }, [profileId]);

  useEffect(() => {
    void refresh();
    const onEnd = () => void refresh();
    window.addEventListener(NATIVE_PAIRING_END_EVENT, onEnd);
    return () => window.removeEventListener(NATIVE_PAIRING_END_EVENT, onEnd);
  }, [refresh]);

  async function remove(key: string) {
    if (!profileId) return;
    setBusy(key);
    try {
      await revokePairedExtension(profileId, key);
      await refresh();
    } catch (e) {
      logError("Removing the paired extension failed", e);
      toast.error("Removing the extension didn't work");
    } finally {
      setBusy(null);
    }
  }

  return (
    <SettingsGroup label="Browser extensions" footnote={FOOTNOTE}>
      {paired.length === 0 ? (
        <SettingsRow icon={PuzzleIcon} label="No extension paired" />
      ) : (
        paired.map((extension) => (
          <SettingsRow
            key={extension.key}
            icon={PuzzleIcon}
            label={`${browserName(extension.browser)} extension`}
            hint={`Paired ${pairedDate(extension.pairedAt)}`}
            control={
              <Button
                variant="outline"
                aria-label={`Remove the ${browserName(extension.browser)} extension`}
                disabled={busy !== null}
                onClick={() => void remove(extension.key)}
              >
                Remove
              </Button>
            }
          />
        ))
      )}
    </SettingsGroup>
  );
}
