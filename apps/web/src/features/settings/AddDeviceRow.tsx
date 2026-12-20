import { ADD_DEVICE_COPY, qrCodePath, SETUP_CODE_ERROR_MESSAGES, useSetupCode } from "@repo/client";
import { toast } from "@repo/ui";
import { Button } from "@repo/ui/components/Button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@repo/ui/components/Dialog";
import { CopyIcon, QrCodeIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { QrCode } from "@/components/QrCode";
import { useCopySecret } from "@/lib/clipboard";
import PasswordConfirmForm from "./PasswordConfirmForm";
import { SettingsRow, useSettingsButtonSize } from "./SettingsRow";

/** The code on screen only: no download or print, so it never becomes a file (ADR 0008 D5). */
function SetupCodeView({ code }: { code: string }) {
  const qr = useMemo(() => qrCodePath(code), [code]);
  const copy = useCopySecret();

  return (
    <>
      <div className="my-4 flex flex-col items-center gap-4">
        <QrCode qr={qr} title="Setup code QR code" className="size-56 rounded-lg" />
        <textarea
          aria-label="Setup code"
          className="w-full resize-none break-all rounded-lg border border-border bg-muted p-3 font-mono text-xs"
          rows={4}
          readOnly
          value={code}
          onFocus={(event) => event.currentTarget.select()}
        />
      </div>
      <DialogFooter>
        <Button
          variant="secondary"
          onClick={() => {
            void copy(code).then((copied) => {
              if (copied) toast.success("Setup code copied");
              else toast.error("Couldn't copy the setup code");
            });
          }}
        >
          <CopyIcon />
          Copy
        </Button>
        <DialogClose render={<Button>Done</Button>} />
      </DialogFooter>
    </>
  );
}

/** Settings → Security → Add a device, for a profile that stores a secret key. */
export function AddDeviceRow() {
  const [open, setOpen] = useState(false);
  const { code, error, pending, showSetupCode, clear } = useSetupCode();
  const size = useSettingsButtonSize();
  const onOpenChange = (next: boolean) => {
    clear();
    setOpen(next);
  };

  return (
    <>
      <SettingsRow
        label={ADD_DEVICE_COPY.label}
        hint={ADD_DEVICE_COPY.hint}
        control={
          <Button variant="outline" size={size} onClick={() => onOpenChange(true)}>
            Show code
          </Button>
        }
      />
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{ADD_DEVICE_COPY.label}</DialogTitle>
            <DialogDescription>
              {code ? ADD_DEVICE_COPY.shown : ADD_DEVICE_COPY.confirm}
            </DialogDescription>
          </DialogHeader>
          {code ? (
            <SetupCodeView code={code} />
          ) : (
            <PasswordConfirmForm
              onSubmit={showSetupCode}
              error={error}
              message={(e) => SETUP_CODE_ERROR_MESSAGES[e]}
              pending={pending}
              submitLabel="Show setup code"
              icon={<QrCodeIcon />}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
