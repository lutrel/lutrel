import { Button } from "@repo/ui/components/Button";
import { FieldError } from "@repo/ui/components/Field";
import { Spinner } from "@repo/ui/components/Spinner";
import { ArrowLeftIcon, LaptopIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type {
  DesktopPairingOutcome,
  DesktopStatus,
  DesktopUnlockError,
  PopupRequest,
} from "../shared/protocol";
import { IconButton } from "./IconButton";
import type { Send } from "./Popup";

/** How often the popup asks whether the app confirmed a pairing: it has no push channel. */
export const DESKTOP_POLL_MS = 1000;

const UNAVAILABLE = "The desktop app didn't answer. Open it and try again.";

const PAIRING_FAILED: Record<Exclude<DesktopPairingOutcome, "paired">, string> = {
  refused: "The desktop app didn't confirm the pairing. Try again.",
  locked: "Unlock the desktop app first, then pair.",
  busy: "The desktop app is pairing another browser. Try again in a moment.",
  timeout: "The pairing timed out. Try again.",
  unavailable: UNAVAILABLE,
  failed: "Pairing didn't work. Try again.",
};

export const DESKTOP_UNLOCK_FAILED: Record<DesktopUnlockError, string> = {
  locked: "The desktop app is locked. Unlock it there, or use your password.",
  not_paired: "The desktop app no longer knows this browser. Pair it again.",
  unavailable: UNAVAILABLE,
  failed: "The desktop app's vault didn't open this profile. Use your password.",
};

/**
 * The locked popup's unlock through the desktop app, shown only while the app's host answers.
 * Unpaired, the click pairs first: the popup shows the code to type into the app and waits; the
 * popup may close meanwhile (the user clicks into the app), and opened again it unlocks once paired.
 */
export function DesktopUnlockButton({ profileId, send }: { profileId: string; send: Send }) {
  const [desktop, setDesktop] = useState<DesktopStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const unlock = useCallback(async () => {
    setBusy(true);
    setError(undefined);
    const reply = await send({ type: "desktopUnlock", profileId });
    setBusy(false);
    if (reply?.desktop) setDesktop(reply.desktop);
    if (!reply) setError(UNAVAILABLE);
    else if (reply.desktopError) setError(DESKTOP_UNLOCK_FAILED[reply.desktopError]);
  }, [send, profileId]);

  const ask = useCallback(
    async (request: PopupRequest) => {
      const next = (await send(request))?.desktop;
      setDesktop(next);
      const outcome = next?.outcome;
      if (outcome === "paired") await unlock();
      else if (outcome) setError(PAIRING_FAILED[outcome]);
    },
    [send, unlock],
  );

  useEffect(() => {
    void ask({ type: "desktopStatus" });
  }, [ask]);

  const code = desktop?.code;
  useEffect(() => {
    if (!code) return;
    const id = setInterval(() => void ask({ type: "desktopStatus" }), DESKTOP_POLL_MS);
    return () => clearInterval(id);
  }, [code, ask]);

  async function pair() {
    setBusy(true);
    setError(undefined);
    await ask({ type: "desktopPair" });
    setBusy(false);
  }

  if (!desktop?.available) return null;
  if (code)
    return (
      <div role="status" className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
        <p>Type this code into the Lutrel desktop app to pair this browser:</p>
        <p aria-label="Pairing code" className="text-center font-mono text-2xl tracking-widest">
          {code}
        </p>
        <Button
          type="button"
          variant="outline"
          onClick={() => void ask({ type: "desktopPairCancel" })}
        >
          Cancel pairing
        </Button>
      </div>
    );
  return (
    <>
      <Button
        type="button"
        variant="outline"
        disabled={busy}
        onClick={() => void (desktop.paired ? unlock() : pair())}
      >
        <LaptopIcon />
        Unlock with desktop app
      </Button>
      {error && <FieldError variant="box">{error}</FieldError>}
    </>
  );
}

/** Settings: whether this browser is paired with the desktop app, and forgetting it. */
export function DesktopView({ send, onBack }: { send: Send; onBack: () => void }) {
  const [desktop, setDesktop] = useState<DesktopStatus>();
  const [failed, setFailed] = useState(false);

  const ask = useCallback(
    async (request: PopupRequest) => {
      const reply = await send(request);
      setFailed(!reply?.desktop);
      if (reply?.desktop) setDesktop(reply.desktop);
    },
    [send],
  );

  useEffect(() => {
    void ask({ type: "desktopStatus" });
  }, [ask]);

  return (
    <main className="flex flex-col gap-3 p-3">
      <header className="flex items-center gap-2">
        <IconButton label="Back" icon={<ArrowLeftIcon />} onClick={onBack} />
        <h1 className="font-bold font-display text-lg">Desktop app</h1>
      </header>
      {!desktop ? (
        !failed && <Spinner className="size-5 self-center text-muted-foreground" />
      ) : desktop.paired ? (
        <>
          <p className="text-sm">This browser unlocks through the Lutrel desktop app.</p>
          <Button
            type="button"
            variant="outline"
            onClick={() => void ask({ type: "desktopForget" })}
          >
            Forget desktop pairing
          </Button>
          <p className="text-muted-foreground text-sm">
            The desktop app lists this browser until you remove it there too: Settings, Security,
            Browser extensions.
          </p>
        </>
      ) : (
        <p className="text-sm">
          Not paired. While the vault is locked, choose Unlock with desktop app to pair this browser
          with the Lutrel desktop app.
        </p>
      )}
      {failed && <FieldError variant="box">{UNAVAILABLE}</FieldError>}
    </main>
  );
}
