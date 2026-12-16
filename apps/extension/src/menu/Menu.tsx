import { Button } from "@repo/ui/components/Button";
import { Spinner } from "@repo/ui/components/Spinner";
import { type MouseEvent, useEffect, useState } from "react";
import {
  askFrameOwnerToClose,
  MENU_CLOSE,
  type MenuFillOutcome,
  type MenuItem,
  type MenuPage,
  type MenuReply,
  type MenuRequest,
} from "../shared/protocol";
import { browserVisibility, useVisibleClick, type VisibilityDeps } from "../shared/visible-click";

type Send = (request: MenuRequest) => Promise<MenuReply | undefined>;

const FILL_FAILED: Record<Exclude<MenuFillOutcome, "filled" | "confirm">, string> = {
  hidden: "The menu was covered or hidden. Make sure nothing covers it, then click again.",
  no_form: "No sign-in form found here.",
  moved: "The page changed. Click the field again.",
  no_script: "Reload the page, then try again.",
  not_listed: "That login isn't offered here anymore.",
};

const GONE = "This menu expired. Click the field again.";
const LOCKED = "Lutrel is locked. Unlock it from the toolbar button, then click the field again.";

/** Why a fill of `login` in this frame needs the user's confirm. */
function mismatch(login: MenuItem, page: MenuPage): string {
  if (page.crossOrigin)
    return `This field is in a frame from ${page.host}, inside another website. Fill ${login.title} here anyway?`;
  return login.host
    ? `${login.title} is saved for ${login.host}, not exactly ${page.host}. Fill it anyway?`
    : `${login.title} has no website saved for ${page.host}. Fill it anyway?`;
}

const closeMenu = () => askFrameOwnerToClose(MENU_CLOSE);

// A page can't script this extension-origin frame, so a trusted click here is the user's own.
const realClick = (event: MouseEvent) => event.nativeEvent.isTrusted;

/**
 * The inline menu, framed under a login field (see apps/extension/CLAUDE.md): the logins the
 * background offers for the frame it was opened for, a fill on a click, a confirm where needed.
 */
export function Menu({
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
  const [reply, setReply] = useState<MenuReply | null>(null);
  const [confirming, setConfirming] = useState<MenuItem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The list and a confirm each must have been seen for a while before a click on them counts.
  const shownLongEnough = useVisibleClick(confirming ?? reply, visibility);

  useEffect(() => {
    let stale = false;
    send({ type: "logins", token }).then(
      (answer) => {
        if (!stale) setReply(answer ?? { state: "gone" });
      },
      () => {
        if (!stale) setReply({ state: "gone" });
      },
    );
    return () => {
      stale = true;
    };
  }, [send, token]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenu();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  async function fill(login: MenuItem, confirmed: boolean) {
    setConfirming(null);
    setNotice(null);
    const answer = await send({ type: "fill", token, recordId: login.recordId, confirmed });
    if (answer?.state === "fill") {
      if (answer.outcome === "filled") return;
      if (answer.outcome === "confirm") return setConfirming(login);
      return setNotice(FILL_FAILED[answer.outcome]);
    }
    if (answer?.state === "locked") return setNotice(LOCKED);
    setNotice(GONE);
  }

  function choose(event: MouseEvent, login: MenuItem, confirmed = false) {
    if (!isRealClick(event) || !shownLongEnough()) return;
    if (login.confirm && !confirmed) return setConfirming(login);
    void fill(login, confirmed);
  }

  if (!reply)
    return (
      <main className="flex h-full items-center justify-center p-3">
        <Spinner />
      </main>
    );
  if (reply.state !== "open")
    return (
      <main className="p-3 text-muted-foreground text-sm">
        <p role="status">{reply.state === "locked" ? LOCKED : GONE}</p>
      </main>
    );
  const { page, logins } = reply;

  return (
    <main className="flex flex-col gap-2 p-2 text-sm">
      {notice && (
        <p role="alert" className="text-destructive">
          {notice}
        </p>
      )}
      {confirming ? (
        <div role="alertdialog" aria-label="Fill here?" className="flex flex-col gap-2 p-1">
          <p>{mismatch(confirming, page)}</p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={(event) => choose(event, confirming, true)}
            >
              Fill anyway
            </Button>
          </div>
        </div>
      ) : logins.length === 0 ? (
        <p role="status" className="p-1 text-muted-foreground">
          No logins saved for {page.host}.
        </p>
      ) : (
        <ul aria-label={`Logins for ${page.host}`} className="flex flex-col">
          {logins.map((login) => (
            <li key={login.recordId}>
              <button
                type="button"
                className="flex w-full cursor-pointer flex-col items-start rounded-lg px-2.5 py-2 text-left outline-none hover:bg-foreground/5 focus-visible:ring-4 focus-visible:ring-ring/25"
                onClick={(event) => choose(event, login)}
              >
                <span className="max-w-full truncate font-medium">{login.title}</span>
                {(login.username ?? login.host) && (
                  <span className="max-w-full truncate text-muted-foreground text-xs">
                    {login.username ?? login.host}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
