import { PreferencesProvider } from "@repo/client";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@repo/ui/components/Empty";
import { FieldError } from "@repo/ui/components/Field";
import { Spinner } from "@repo/ui/components/Spinner";
import { useCallback, useEffect, useState } from "react";
import { preferences } from "../shared/preferences";
import type { PopupReply, PopupRequest } from "../shared/protocol";
import { AppearanceView } from "./AppearanceView";
import { BiometricView, BiometricWindow } from "./BiometricView";
import { biometricActionOf } from "./biometric";
import { DesktopView } from "./DesktopView";
import { GeneratorView } from "./GeneratorView";
import { LoginsView } from "./LoginsView";
import { UnlockView } from "./UnlockView";
import { askBackground } from "./vault-client";
import { useWebAppMismatch } from "./web-check";

/** Sends a request and shows its reply; `undefined` when the background didn't answer. */
export type Send = (request: PopupRequest) => Promise<PopupReply | undefined>;

type View = "main" | "generator" | "appearance" | "biometric" | "desktop";

function NoAnswer() {
  return (
    <Empty role="alert">
      <EmptyHeader>
        <EmptyTitle>No answer</EmptyTitle>
        <EmptyDescription>
          The extension didn't answer. Close the popup and try again.
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

/** The unlocked popup's view; the logins on `main`. */
function UnlockedView({
  view,
  setView,
  reply,
  send,
}: {
  view: View;
  setView: (view: View) => void;
  reply: PopupReply;
  send: Send;
}) {
  const back = () => setView("main");
  if (view === "generator") return <GeneratorView send={send} onBack={back} />;
  if (view === "biometric")
    return <BiometricView status={reply.status} send={send} onBack={back} />;
  if (view === "desktop") return <DesktopView send={send} onBack={back} />;
  return (
    <LoginsView
      status={reply.status}
      send={send}
      onGenerate={() => setView("generator")}
      onAppearance={() => setView("appearance")}
      onBiometric={() => setView("biometric")}
      onDesktop={() => setView("desktop")}
    />
  );
}

/** The biometric popout, the appearance (locked or not), the unlock, or the unlocked views. */
function PopupView({
  view,
  setView,
  reply,
  send,
  webMismatch,
  removeFailed,
}: {
  view: View;
  setView: (view: View) => void;
  reply: PopupReply;
  send: Send;
  webMismatch: boolean;
  removeFailed: boolean;
}) {
  const [biometricAction] = useState(() => biometricActionOf(window.location.hash));
  if (biometricAction)
    return <BiometricWindow action={biometricAction} status={reply.status} send={send} />;
  if (view === "appearance") return <AppearanceView onBack={() => setView("main")} />;
  if (!reply.status.unlocked)
    return (
      <UnlockView
        reply={reply}
        send={send}
        onAppearance={() => setView("appearance")}
        touchIdBlocked={webMismatch}
        removeFailed={removeFailed}
      />
    );
  return <UnlockedView view={view} setView={setView} reply={reply} send={send} />;
}

export function Popup() {
  const [reply, setReply] = useState<PopupReply | null>(null);
  const [failed, setFailed] = useState(false);
  const [removeFailed, setRemoveFailed] = useState(false);
  const [view, setView] = useState<View>("main");
  const webMismatch = useWebAppMismatch();

  const send = useCallback<Send>(async (request) => {
    try {
      const next = await askBackground(request);
      setFailed(false);
      setReply(next);
      // Kept past the next replies: the locked view asks for the desktop app as soon as it opens.
      setRemoveFailed((was) =>
        next.removed === undefined ? was && !next.status.unlocked : !next.removed,
      );
      return next;
    } catch {
      setFailed(true);
      return undefined;
    }
  }, []);

  useEffect(() => {
    void send({ type: "status" });
  }, [send]);

  if (failed && !reply) return <NoAnswer />;
  if (!reply)
    return (
      <div aria-busy="true" className="grid place-items-center p-10">
        <Spinner className="size-6 text-muted-foreground" />
      </div>
    );
  return (
    <PreferencesProvider store={preferences}>
      {webMismatch && (
        <FieldError variant="box" className="m-3 mb-0">
          The web app's code does not match its published release. Touch ID is refused. Don't sign
          in or enter your password on its site.
        </FieldError>
      )}
      {failed && (
        <FieldError variant="box" className="m-3 mb-0">
          The extension didn't answer. Try again.
        </FieldError>
      )}
      <PopupView
        view={view}
        setView={setView}
        reply={reply}
        send={send}
        webMismatch={webMismatch}
        removeFailed={removeFailed}
      />
    </PreferencesProvider>
  );
}
