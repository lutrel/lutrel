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

export function Popup() {
  const [reply, setReply] = useState<PopupReply | null>(null);
  const [failed, setFailed] = useState(false);
  const [view, setView] = useState<"main" | "generator" | "appearance" | "biometric" | "desktop">(
    "main",
  );
  const [biometricAction] = useState(() => biometricActionOf(window.location.hash));
  const webMismatch = useWebAppMismatch();
  const back = () => setView("main");
  const openAppearance = () => setView("appearance");

  const send = useCallback<Send>(async (request) => {
    try {
      const next = await askBackground(request);
      setFailed(false);
      setReply(next);
      return next;
    } catch {
      setFailed(true);
      return undefined;
    }
  }, []);

  useEffect(() => {
    void send({ type: "status" });
  }, [send]);

  if (failed && !reply)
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
      {biometricAction ? (
        <BiometricWindow action={biometricAction} status={reply.status} send={send} />
      ) : view === "appearance" ? (
        <AppearanceView onBack={back} />
      ) : !reply.status.unlocked ? (
        <UnlockView
          reply={reply}
          send={send}
          onAppearance={openAppearance}
          touchIdBlocked={webMismatch}
        />
      ) : view === "generator" ? (
        <GeneratorView send={send} onBack={back} />
      ) : view === "biometric" ? (
        <BiometricView status={reply.status} send={send} onBack={back} />
      ) : view === "desktop" ? (
        <DesktopView send={send} onBack={back} />
      ) : (
        <LoginsView
          status={reply.status}
          send={send}
          onGenerate={() => setView("generator")}
          onAppearance={openAppearance}
          onBiometric={() => setView("biometric")}
          onDesktop={() => setView("desktop")}
        />
      )}
    </PreferencesProvider>
  );
}
