import { Button } from "@repo/ui/components/Button";
import { Spinner } from "@repo/ui/components/Spinner";
import { type MouseEvent, useEffect, useState } from "react";
import { LoginChoice } from "../shared/LoginChoice";
import {
  askFrameOwnerToClose,
  SAVE_PROMPT_CLOSE,
  type SaveOfferView,
  type SaveReply,
  type SaveRequest,
} from "../shared/protocol";
import { offerAction, offerQuestion, offerRecordId } from "../shared/save-offer";
import { browserVisibility, useVisibleClick, type VisibilityDeps } from "../shared/visible-click";

type Send = (request: SaveRequest) => Promise<SaveReply | undefined>;

const LOCKED = "Lutrel locked meanwhile. Unlock it from the toolbar button to save this login.";
const FAILED = "Couldn't save the login. Try again from the toolbar button.";
const HIDDEN = "This prompt was covered or hidden. Make sure nothing covers it, then click again.";

const closePrompt = () => askFrameOwnerToClose(SAVE_PROMPT_CLOSE);

// A page can't script this extension-origin frame, so a trusted click here is the user's own.
const realClick = (event: MouseEvent) => event.nativeEvent.isTrusted;

/**
 * The save prompt, framed into the top page after a login form was submitted (see
 * apps/extension/CLAUDE.md): the background's offer for the captured login, saved on a click.
 */
export function SavePrompt({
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
  const [reply, setReply] = useState<SaveReply | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [chosen, setChosen] = useState("");
  const shownLongEnough = useVisibleClick(reply, visibility);

  useEffect(() => {
    let stale = false;
    send({ type: "offer", token }).then(
      (answer) => {
        if (stale) return;
        if (!answer || answer.state === "gone") return closePrompt();
        setChosen("");
        setReply(answer);
      },
      () => {
        if (!stale) closePrompt();
      },
    );
    return () => {
      stale = true;
    };
  }, [send, token]);

  async function save(event: MouseEvent, offer: SaveOfferView) {
    if (!isRealClick(event) || !shownLongEnough()) return;
    const recordId = offerRecordId(offer, chosen);
    if (offer.kind === "choose" && !recordId) return;
    setBusy(true);
    setNotice(null);
    const answer = await send({ type: "save", token, ...(recordId && { recordId }) }).catch(
      () => undefined,
    );
    setBusy(false);
    if (answer?.state === "saved") return setReply(answer);
    if (answer?.state === "gone") return closePrompt();
    if (answer?.state === "hidden") return setNotice(HIDDEN);
    setReply(answer?.state === "locked" ? answer : { state: "failed" });
  }

  async function dismiss(event: MouseEvent) {
    if (!isRealClick(event)) return;
    await send({ type: "dismiss", token }).catch(() => undefined);
    closePrompt();
  }

  if (!reply)
    return (
      <main className="flex h-full items-center justify-center p-3">
        <Spinner />
      </main>
    );
  if (reply.state !== "open")
    return (
      <main className="flex flex-col gap-2 p-3 text-sm">
        <p role={reply.state === "saved" ? "status" : "alert"}>
          {reply.state === "saved" ? "Saved." : reply.state === "locked" ? LOCKED : FAILED}
        </p>
        <div className="flex justify-end">
          <Button type="button" variant="outline" size="sm" onClick={closePrompt}>
            Close
          </Button>
        </div>
      </main>
    );
  const { offer } = reply;

  return (
    <main className="flex flex-col gap-3 p-3 text-sm">
      {notice && (
        <p role="alert" className="text-destructive">
          {notice}
        </p>
      )}
      <p className="break-words">{offerQuestion(offer)}</p>
      <div className="flex justify-end gap-2">
        {offer.kind === "choose" && (
          <LoginChoice logins={offer.logins} value={chosen} onChange={setChosen} />
        )}
        <Button type="button" variant="outline" size="sm" onClick={(event) => void dismiss(event)}>
          Not now
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={busy || (offer.kind === "choose" && chosen === "")}
          onClick={(event) => void save(event, offer)}
        >
          {offerAction(offer)}
        </Button>
      </div>
    </main>
  );
}
