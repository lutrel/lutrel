import {
  SECRET_KEY_ACTION_COPY,
  SECRET_KEY_KIT_DESCRIPTION,
  type SecretKeyAction,
  secretKeyChangeMessage,
  secretKeySettingsHint,
  useChangeSecretKey,
} from "@repo/client";
import { toast } from "@repo/ui";
import { Button } from "@repo/ui/components/Button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@repo/ui/components/Dialog";
import { KeyRoundIcon, RefreshCwIcon, ShieldOffIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { RecoveryKeyDialog } from "@/features/auth";
import { AddDeviceRow } from "./AddDeviceRow";
import PasswordConfirmForm from "./PasswordConfirmForm";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow, useSettingsButtonSize } from "./SettingsRow";

type ChangeSecretKey = ReturnType<typeof useChangeSecretKey>;

const ICONS: Record<SecretKeyAction, ReactNode> = {
  on: <KeyRoundIcon />,
  rotate: <RefreshCwIcon />,
  off: <ShieldOffIcon />,
};

/** The password that starts a change (a fresh login); the kit dialog follows for on and rotate. */
function SecretKeyChangeDialog({
  action,
  open,
  onClose,
  change,
}: {
  action: SecretKeyAction;
  open: boolean;
  onClose: () => void;
  change: ChangeSecretKey;
}) {
  const copy = SECRET_KEY_ACTION_COPY[action];

  return (
    <Dialog
      open={open}
      onOpenChange={(open) => {
        if (change.changing) return;
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.description}</DialogDescription>
        </DialogHeader>
        <PasswordConfirmForm
          onSubmit={async (password) => {
            if (!(await change.changeSecretKey(action, password))) return;
            toast.success(copy.done);
            onClose();
          }}
          error={change.error}
          message={(error) => secretKeyChangeMessage(error, action)}
          pending={change.changing}
          submitLabel={copy.submit}
          destructive={action === "off"}
          icon={ICONS[action]}
        />
      </DialogContent>
      <RecoveryKeyDialog
        recoveryKey={change.kit?.recoveryKey ?? null}
        secretKey={change.kit?.secretKey}
        email={change.kit?.email}
        description={SECRET_KEY_KIT_DESCRIPTION}
        onDone={change.onKitSaved}
      />
    </Dialog>
  );
}

/**
 * Settings → Security → Secret key (ADR 0008 D6): turn it on, rotate it, turn it off. Linked
 * profiles only, and only online: each is a password change with the same password.
 */
export default function SecretKeySettings() {
  const change = useChangeSecretKey();
  // The action stays while the dialog closes, so its text doesn't change mid-animation.
  const [dialog, setDialog] = useState<{ action: SecretKeyAction; open: boolean }>({
    action: "on",
    open: false,
  });
  const size = useSettingsButtonSize();
  if (!change.available) return null;
  const { enabled, blocked } = change;
  const hint = secretKeySettingsHint(blocked, enabled);
  const open = (action: SecretKeyAction) => {
    change.clearError();
    setDialog({ action, open: true });
  };

  return (
    <SettingsGroup label="Secret key">
      <SettingsRow
        label="Secret key"
        status={
          enabled === undefined
            ? undefined
            : enabled
              ? { label: "On", tone: "success" }
              : { label: "Off", tone: "neutral" }
        }
        hint={hint}
        stackOnPhone={enabled}
        control={
          enabled ? (
            <>
              <Button
                variant="outline"
                size={size}
                disabled={blocked}
                onClick={() => open("rotate")}
              >
                New secret key
              </Button>
              <Button variant="outline" size={size} disabled={blocked} onClick={() => open("off")}>
                Turn off
              </Button>
            </>
          ) : (
            <Button
              size={size}
              disabled={blocked || enabled === undefined}
              onClick={() => open("on")}
            >
              Turn on
            </Button>
          )
        }
      />
      {enabled && <AddDeviceRow />}
      <SecretKeyChangeDialog
        action={dialog.action}
        open={dialog.open}
        onClose={() => setDialog((d) => ({ ...d, open: false }))}
        change={change}
      />
    </SettingsGroup>
  );
}
