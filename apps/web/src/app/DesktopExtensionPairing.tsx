import { logError } from "@repo/client";
import { toast } from "@repo/ui";
import { Button } from "@repo/ui/components/Button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@repo/ui/components/Dialog";
import { Input } from "@repo/ui/components/Input";
import { Label } from "@repo/ui/components/Label";
import { Spinner } from "@repo/ui/components/Spinner";
import { FingerprintIcon } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import {
  browserName,
  cancelPairing,
  confirmPairing,
  type PairingFailure,
  type PairingRequest,
  usePairingRequest,
} from "@/lib/desktop-shell";

const CODE = /^\d{6}$/;

const FAILURES: Record<PairingFailure, string> = {
  code_mismatch: "The codes don't match. Nothing was paired: start again in the extension.",
  not_confirmed: "Touch ID didn't confirm it. Nothing was paired: start again in the extension.",
  locked: "The vault locked. Nothing was paired.",
  no_pairing: "The pairing ended. Start again in the extension.",
  not_stored: "Pairing didn't work. Start again in the extension.",
};

function failureMessage(error: unknown): string {
  return typeof error === "string" && error in FAILURES
    ? FAILURES[error as PairingFailure]
    : FAILURES.not_stored;
}

/** The desktop app's pairing sheet (docs/architecture/native-messaging.md, Pairing): the user types the code
 * the extension shows, then Touch ID. One try: a wrong code or a failed prompt ends the pairing. */
export function DesktopExtensionPairing() {
  const request = usePairingRequest();
  const [done, setDone] = useState<string | null>(null);
  return request && request.pairing !== done ? (
    <PairingDialog
      key={request.pairing}
      request={request}
      onDone={() => setDone(request.pairing)}
    />
  ) : null;
}

function PairingDialog({ request, onDone }: { request: PairingRequest; onDone: () => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const inputId = useId();
  const browser = browserName(request.browser);

  const cancel = () => {
    if (busy) return;
    void cancelPairing(request.pairing).catch((e: unknown) =>
      logError("Cancelling the pairing failed", e),
    );
    onDone();
  };

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!CODE.test(code) || busy) return;
    setBusy(true);
    try {
      await confirmPairing(request.pairing, code);
      toast.success(`${browser} extension paired`);
    } catch (e) {
      toast.error(failureMessage(e));
    } finally {
      setBusy(false);
      onDone();
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && cancel()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={(event) => void onSubmit(event)}>
          <DialogHeader>
            <DialogTitle>Pair the {browser} extension?</DialogTitle>
            <DialogDescription>
              Once paired, the extension unlocks while this vault is open here. Enter the 6-digit
              code the extension shows, then confirm with Touch ID. Didn't start this? Cancel.
            </DialogDescription>
          </DialogHeader>
          <div className="my-4 flex flex-col gap-2">
            <Label htmlFor={inputId}>Code from the extension</Label>
            <Input
              id={inputId}
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
              autoComplete="off"
              inputMode="numeric"
              placeholder="123456"
              disabled={busy}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="secondary" disabled={busy} onClick={cancel}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !CODE.test(code)}>
              {busy ? <Spinner /> : <FingerprintIcon />}
              Pair with Touch ID
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
