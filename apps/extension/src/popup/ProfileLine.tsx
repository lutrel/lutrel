import { removeVaultDescription } from "@repo/client";
import { cn } from "@repo/ui/lib/utils";
import { TrashIcon } from "lucide-react";
import { useState } from "react";
import type { ProfileSummary } from "../shared/protocol";
import { ConfirmBox } from "./ConfirmBox";
import { IconButton } from "./IconButton";
import type { Send } from "./Popup";

/** A profile's name with its removal from this device, which asks first and says what it loses. */
export function ProfileLine({
  profile,
  send,
  className,
}: {
  profile: ProfileSummary;
  send: Send;
  /** For the name alone. */
  className?: string;
}) {
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState<number>();
  const [busy, setBusy] = useState(false);
  const { profileId, label } = profile;
  const linked = profile.mode === "linked";

  function ask() {
    setPending(undefined);
    setConfirming(true);
    if (linked)
      void send({ type: "pendingChanges", profileId }).then((reply) =>
        setPending(reply?.pendingChanges),
      );
  }

  async function remove() {
    setBusy(true);
    await send({ type: "removeProfile", profileId });
    setBusy(false);
    setConfirming(false);
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <p className={cn("min-w-0 truncate", className)}>{label}</p>
        <IconButton
          label={`Remove ${label} from this device`}
          tip="Remove from this device"
          icon={<TrashIcon />}
          onClick={ask}
        />
      </div>
      {confirming && (
        <ConfirmBox
          label="Remove vault from this device?"
          confirm="Remove vault"
          busy={busy}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void remove()}
        >
          {removeVaultDescription(linked, pending)}
        </ConfirmBox>
      )}
    </div>
  );
}
