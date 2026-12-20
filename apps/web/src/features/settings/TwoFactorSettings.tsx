import { TWO_FACTOR_ERROR_MESSAGES, useStore, useTwoFactor } from "@repo/client";
import { Button } from "@repo/ui/components/Button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@repo/ui/components/Dialog";
import { RefreshCwIcon, ShieldOffIcon } from "lucide-react";
import { type ReactElement, useState } from "react";
import BackupCodes from "./BackupCodes";
import EnableTwoFactorDialog from "./EnableTwoFactorDialog";
import PasswordConfirmForm from "./PasswordConfirmForm";
import { SettingsRow, useSettingsButtonSize } from "./SettingsRow";

/** Turn two-factor off again: the master password, and the code (asked by the fresh login). */
function DisableTwoFactorDialog({ children }: { children: ReactElement }) {
  const [open, setOpen] = useState(false);
  const { disable, error, clearError, pending } = useTwoFactor();

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        if (next) clearError();
        setOpen(next);
      }}
    >
      <DialogTrigger render={children} />
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Turn off two-factor?</DialogTitle>
          <DialogDescription>
            Signing in to your account will need only your password again. Your backup codes stop
            working.
          </DialogDescription>
        </DialogHeader>
        <PasswordConfirmForm
          onSubmit={async (password) => {
            if (await disable(password)) setOpen(false);
          }}
          error={error}
          message={(e) => TWO_FACTOR_ERROR_MESSAGES[e]}
          pending={pending}
          submitLabel="Turn off"
          destructive
          icon={<ShieldOffIcon />}
        />
      </DialogContent>
    </Dialog>
  );
}

/** New backup codes in place of the old ones, shown once. */
function RegenerateBackupCodesDialog({ children }: { children: ReactElement }) {
  const [open, setOpen] = useState(false);
  const [codes, setCodes] = useState<string[]>();
  const [saved, setSaved] = useState(false);
  const { regenerateBackupCodes, error, clearError, pending } = useTwoFactor();
  const closable = !codes || saved;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending || (!next && !closable)) return;
        if (next) {
          clearError();
          setCodes(undefined);
          setSaved(false);
        }
        setOpen(next);
      }}
    >
      <DialogTrigger render={children} />
      <DialogContent className="sm:max-w-md" showCloseButton={closable}>
        <DialogHeader>
          <DialogTitle>{codes ? "Save your backup codes" : "New backup codes?"}</DialogTitle>
          <DialogDescription>
            {codes
              ? "Each code signs you in once if you lose your authenticator. They're shown only now: save them somewhere safe, outside this vault."
              : "Your current backup codes stop working and you get ten new ones."}
          </DialogDescription>
        </DialogHeader>
        {codes ? (
          <>
            <BackupCodes codes={codes} onSaved={() => setSaved(true)} />
            <DialogFooter>
              <Button disabled={!saved} onClick={() => setOpen(false)}>
                I saved them
              </Button>
            </DialogFooter>
          </>
        ) : (
          <PasswordConfirmForm
            onSubmit={async (password) => setCodes(await regenerateBackupCodes(password))}
            error={error}
            message={(e) => TWO_FACTOR_ERROR_MESSAGES[e]}
            pending={pending}
            submitLabel="Get new codes"
            icon={<RefreshCwIcon />}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

type TwoFactorStatus = ReturnType<typeof useTwoFactor>["status"];

function twoFactorHint(blocked: boolean, status: TwoFactorStatus) {
  if (blocked) return "Two-factor settings need a connection to the server.";
  if (!status) return "Checking your account…";
  if (!status.enabled)
    return "Ask for a code from an authenticator app when you sign in. Unlocking this device stays password-only.";
  const left = status.backupCodesLeft ?? 0;
  return `Signing in asks for a code from your authenticator app. ${left === 1 ? "1 backup code" : `${left} backup codes`} left.`;
}

/**
 * Two-factor for the account's server login (TOTP + backup codes), opt-in: a
 * row of the account's sign-in group. Online accounts only; it guards the
 * server, not this device's unlock.
 */
export default function TwoFactorSettings() {
  const { profile } = useStore();
  const { status, blocked } = useTwoFactor();
  const [enabling, setEnabling] = useState(false);
  if (profile?.mode !== "linked") return null;
  const enabled = status?.enabled === true;

  return (
    <>
      <SettingsRow
        label="Two-factor authentication"
        // Unknown while loading or offline: never claim "off" for an account that has it on.
        status={
          status &&
          (enabled ? { label: "On", tone: "success" } : { label: "Off", tone: "destructive" })
        }
        hint={twoFactorHint(blocked, status)}
        stackOnPhone={enabled}
        control={
          <TwoFactorControls
            enabled={enabled}
            disabled={blocked}
            loading={status === undefined}
            onEnable={() => setEnabling(true)}
          />
        }
      />
      <EnableTwoFactorDialog open={enabling} onOpenChange={setEnabling} />
    </>
  );
}

function TwoFactorControls({
  enabled,
  disabled,
  loading,
  onEnable,
}: {
  enabled: boolean;
  disabled: boolean;
  loading: boolean;
  onEnable: () => void;
}) {
  const size = useSettingsButtonSize();
  if (!enabled) {
    return (
      <Button size={size} disabled={disabled || loading} onClick={onEnable}>
        Turn on
      </Button>
    );
  }
  return (
    <>
      <RegenerateBackupCodesDialog>
        <Button variant="outline" size={size} disabled={disabled}>
          New backup codes
        </Button>
      </RegenerateBackupCodesDialog>
      <DisableTwoFactorDialog>
        <Button variant="outline" size={size} disabled={disabled}>
          Turn off
        </Button>
      </DisableTwoFactorDialog>
    </>
  );
}
