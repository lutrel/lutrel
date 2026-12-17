import { Button } from "@repo/ui/components/Button";
import { Spinner } from "@repo/ui/components/Spinner";
import { type MouseEvent, useEffect, useState } from "react";
import {
  askFrameOwnerToClose,
  PASSKEY_PROMPT_CLOSE,
  type PasskeyAccount,
  type PasskeyReply,
  type PasskeyRequest,
  type PasskeyView,
} from "../shared/protocol";
import { browserVisibility, useVisibleClick, type VisibilityDeps } from "../shared/visible-click";

type Send = (request: PasskeyRequest) => Promise<PasskeyReply | undefined>;

/** How often a locked prompt asks again, so it opens once the user unlocked from the toolbar. */
export const LOCKED_POLL_MS = 2_000;

const HIDDEN = "This prompt was covered or hidden. Make sure nothing covers it, then click again.";
const FAILED = "Couldn't save the passkey. Try again, or use the browser's passkey.";
const SIGN_FAILED = "Couldn't sign in with the passkey. Try again, or use the browser's passkey.";

const closePrompt = () => askFrameOwnerToClose(PASSKEY_PROMPT_CLOSE);

// A page can't script this extension-origin frame, so a trusted click here is the user's own.
const realClick = (event: MouseEvent) => event.nativeEvent.isTrusted;

const account = ({ userName, displayName }: { userName?: string; displayName?: string }) =>
  displayName && userName && displayName !== userName
    ? `${displayName} (${userName})`
    : (userName ?? displayName ?? "");

const accountLabel = (passkey: PasskeyAccount) => account(passkey) || passkey.title;

function question(state: "open" | "locked" | "exists", passkey: PasskeyView): string {
  if (state === "locked")
    return `Lutrel is locked. Unlock it from the toolbar button to save a passkey for ${passkey.rpId}.`;
  if (state === "exists")
    return `Lutrel already holds a passkey for ${passkey.rpId} for this account.`;
  const who = account(passkey);
  return `Save a passkey for ${passkey.rpId}${who ? ` as ${who}` : ""} in Lutrel?`;
}

type SignInReply = Extract<PasskeyReply, { state: "choose" | "signInLocked" | "failed" }>;
type End = (event: MouseEvent, type: "native" | "cancel") => void;

const isLocked = (reply: PasskeyReply | null) =>
  reply?.state === "locked" || reply?.state === "signInLocked";

/** A sign-in's views: its passkeys, locked, or a sign-in that failed. */
function isSignInReply(reply: PasskeyReply, signingIn: boolean): reply is SignInReply {
  if (reply.state === "choose" || reply.state === "signInLocked") return true;
  return signingIn && reply.state === "failed";
}

/** The offer, asked again every `LOCKED_POLL_MS` while locked; none or `gone` closes the prompt. */
function useOffer(send: Send, token: string) {
  const [reply, setReply] = useState<PasskeyReply | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const locked = isLocked(reply);

  useEffect(() => {
    let stale = false;
    const ask = () =>
      send({ type: "offer", token }).then(
        (answer) => {
          if (stale) return;
          if (!answer || answer.state === "gone") return closePrompt();
          if (answer.state === "choose" || answer.state === "signInLocked") setSigningIn(true);
          setReply(answer);
        },
        () => {
          if (!stale) closePrompt();
        },
      );
    if (!locked) void ask();
    const timer = locked ? setInterval(() => void ask(), LOCKED_POLL_MS) : undefined;
    return () => {
      stale = true;
      clearInterval(timer);
    };
  }, [send, token, locked]);

  return { reply, setReply, signingIn };
}

function BrowserButton({ onEnd }: { onEnd: End }) {
  return (
    <Button
      type="button"
      variant="link"
      size="sm"
      className="px-0"
      onClick={(event) => onEnd(event, "native")}
    >
      Use browser passkey instead
    </Button>
  );
}

function CancelButton({ label, onEnd }: { label: string; onEnd: End }) {
  return (
    <Button type="button" variant="outline" size="sm" onClick={(event) => onEnd(event, "cancel")}>
      {label}
    </Button>
  );
}

function NoticeLine({ notice }: { notice: string | null }) {
  return (
    notice && (
      <p role="alert" className="text-destructive">
        {notice}
      </p>
    )
  );
}

function SignInView({
  reply,
  busy,
  notice,
  onSign,
  onEnd,
}: {
  reply: SignInReply;
  busy: boolean;
  notice: string | null;
  onSign: (event: MouseEvent, credentialId: string) => void;
  onEnd: End;
}) {
  return (
    <main className="flex h-full flex-col gap-2 p-3 text-sm">
      <NoticeLine notice={notice} />
      {reply.state === "choose" ? (
        <>
          <p className="break-words">Sign in to {reply.rpId} with a passkey from Lutrel?</p>
          <ul className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto">
            {reply.accounts.map((passkey) => (
              <li key={passkey.credentialId}>
                <Button
                  type="button"
                  size="sm"
                  className="w-full justify-start"
                  disabled={busy}
                  onClick={(event) => onSign(event, passkey.credentialId)}
                >
                  <span className="truncate">Sign in as {accountLabel(passkey)}</span>
                </Button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="break-words" role="alert">
          {reply.state === "signInLocked"
            ? `Lutrel is locked. Unlock it from the toolbar button to sign in to ${reply.rpId} with a passkey.`
            : SIGN_FAILED}
        </p>
      )}
      <div className="flex items-center justify-between gap-2">
        <BrowserButton onEnd={onEnd} />
        <CancelButton label="Cancel" onEnd={onEnd} />
      </div>
    </main>
  );
}

function CreateView({
  reply,
  busy,
  notice,
  onCreate,
  onEnd,
}: {
  reply: PasskeyReply;
  busy: boolean;
  notice: string | null;
  onCreate: (event: MouseEvent) => void;
  onEnd: End;
}) {
  const state =
    reply.state === "open" || reply.state === "exists" || reply.state === "locked"
      ? reply.state
      : null;
  return (
    <main className="flex flex-col gap-2 p-3 text-sm">
      <NoticeLine notice={notice} />
      {state && "passkey" in reply ? (
        <p className="break-words" role={state === "open" ? undefined : "alert"}>
          {question(state, reply.passkey)}
        </p>
      ) : (
        <p role="alert">{FAILED}</p>
      )}
      <div className="flex items-center justify-between gap-2">
        <BrowserButton onEnd={onEnd} />
        <div className="flex gap-2">
          <CancelButton label={state === "exists" ? "Close" : "Cancel"} onEnd={onEnd} />
          {state === "open" && (
            <Button type="button" size="sm" disabled={busy} onClick={onCreate}>
              Save passkey
            </Button>
          )}
        </div>
      </div>
    </main>
  );
}

/**
 * The passkey prompt, framed into the frame whose page asked to create a passkey (see
 * apps/extension/CLAUDE.md, Passkeys): saved on a click, or the browser's own passkey dialog.
 */
export function PasskeyPrompt({
  token,
  send,
  isRealClick = realClick,
  visibility = browserVisibility,
}: {
  token: string;
  send: Send;
  isRealClick?: (event: MouseEvent) => boolean;
  visibility?: VisibilityDeps;
}) {
  const { reply, setReply, signingIn } = useOffer(send, token);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const shownLongEnough = useVisibleClick(reply?.state, visibility);

  /** A save or a sign-in: only on a real click in a prompt shown long enough. */
  async function act(event: MouseEvent, request: PasskeyRequest) {
    if (!isRealClick(event) || !shownLongEnough()) return;
    setBusy(true);
    setNotice(null);
    const answer = await send(request).catch(() => undefined);
    setBusy(false);
    if (answer?.state === "gone") return closePrompt();
    if (answer?.state === "hidden") return setNotice(HIDDEN);
    setReply(answer ?? { state: "failed" });
  }

  async function end(event: MouseEvent, type: "native" | "cancel") {
    if (!isRealClick(event)) return;
    await send({ type, token }).catch(() => undefined);
    // The background has the content script close it; without an answer it closes itself.
    closePrompt();
  }
  const onEnd: End = (event, type) => void end(event, type);

  if (!reply)
    return (
      <main className="flex h-full items-center justify-center p-3">
        <Spinner />
      </main>
    );
  if (reply.state === "created" || reply.state === "signed")
    return (
      <main className="flex h-full items-center justify-center p-3 text-sm">
        <p role="status">{reply.state === "created" ? "Passkey saved." : "Signed in."}</p>
      </main>
    );
  if (isSignInReply(reply, signingIn))
    return (
      <SignInView
        reply={reply}
        busy={busy}
        notice={notice}
        onSign={(event, credentialId) => void act(event, { type: "sign", token, credentialId })}
        onEnd={onEnd}
      />
    );
  return (
    <CreateView
      reply={reply}
      busy={busy}
      notice={notice}
      onCreate={(event) => void act(event, { type: "create", token })}
      onEnd={onEnd}
    />
  );
}
