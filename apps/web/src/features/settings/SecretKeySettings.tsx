import {
  SECRET_KEY_KIT_DESCRIPTION,
  type SecretKeyAction,
  secretKeyChangeMessage,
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
import PasswordConfirmForm from "./PasswordConfirmForm";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow, useSettingsButtonSize } from "./SettingsRow";

type ChangeSecretKey = ReturnType<typeof useChangeSecretKey>;

const ACTIONS: Record<
  SecretKeyAction,
  { title: string; description: string; submit: string; icon: ReactNode; done: string }
> = {
  on: {
    title: "Turn on the secret key?",
    description:
      "You get a new emergency kit with a secret key and a new recovery key. Signing in on a new device then needs the secret key with your password. Your other devices are signed out.",
    submit: "Continue",
    icon: <KeyRoundIcon />,
    done: "Secret key turned on. Sign in on your other devices with the new emergency kit.",
  },
  rotate: {
    title: "Get a new secret key?",
    description:
      "You get a new emergency kit with a new secret key and a new recovery key, and the old ones stop working. Your other devices are signed out.",
    submit: "Continue",
    icon: <RefreshCwIcon />,
    done: "New secret key in place. Sign in on your other devices with the new emergency kit.",
  },
  off: {
    title: "Turn off the secret key?",
    description:
      "Signing in on a new device needs only your password again. Your recovery key stays the same. Your other devices are signed out.",
    submit: "Turn off",
    icon: <ShieldOffIcon />,
    done: "Secret key turned off. Sign in on your other devices with your password alone.",
  },
};

function secretKeyHint(blocked: boolean, enabled: boolean | undefined) {
  if (blocked) return "Changing the secret key needs a connection to the server.";
  if (enabled === undefined) return "Checking this device…";
  return enabled
    ? "Signing in on a new device needs it with your password. It's in your emergency kit."
    : "Protects your account even if the server's data leaks. Signing in on a new device then needs it with your password.";
}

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
  const copy = ACTIONS[action];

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
          icon={copy.icon}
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
  const hint = secretKeyHint(blocked, enabled);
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
      <SecretKeyChangeDialog
        action={dialog.action}
        open={dialog.open}
        onClose={() => setDialog((d) => ({ ...d, open: false }))}
        change={change}
      />
    </SettingsGroup>
  );
}
