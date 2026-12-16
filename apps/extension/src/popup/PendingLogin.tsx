import { Button } from "@repo/ui/components/Button";
import { useEffect, useState } from "react";
import { LoginChoice } from "../shared/LoginChoice";
import type { SaveOfferView } from "../shared/protocol";
import { offerAction, offerQuestion, offerRecordId } from "../shared/save-offer";
import type { Send } from "./Popup";

/**
 * The login captured on a page (while locked, or not saved from the page's prompt yet): save or
 * update it, or let it go. Renders nothing when none waits.
 */
export function PendingLogin({ send }: { send: Send }) {
  const [offer, setOffer] = useState<SaveOfferView | null>(null);
  const [failed, setFailed] = useState(false);
  const [chosen, setChosen] = useState("");

  useEffect(() => {
    let stale = false;
    void send({ type: "pendingLogin" }).then((reply) => {
      if (!stale) setOffer(reply?.pendingLogin ?? null);
    });
    return () => {
      stale = true;
    };
  }, [send]);

  if (!offer) return null;

  async function save(shown: SaveOfferView) {
    const recordId = offerRecordId(shown, chosen);
    if (shown.kind === "choose" && !recordId) return;
    const reply = await send({ type: "savePending", ...(recordId && { recordId }) });
    if (reply?.saved) return setOffer(null);
    setFailed(true);
  }

  function dismiss() {
    setOffer(null);
    void send({ type: "dismissPending" });
  }

  return (
    <section
      aria-label="Captured login"
      className="flex flex-col gap-2 rounded-xl border p-3 text-sm"
    >
      <p className="break-words">{offerQuestion(offer)}</p>
      {failed && (
        <p role="alert" className="text-destructive">
          Couldn't save the login.
        </p>
      )}
      <div className="flex justify-end gap-2">
        {offer.kind === "choose" && (
          <LoginChoice logins={offer.logins} value={chosen} onChange={setChosen} />
        )}
        <Button type="button" variant="outline" size="sm" onClick={dismiss}>
          Not now
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={offer.kind === "choose" && chosen === ""}
          onClick={() => void save(offer)}
        >
          {offerAction(offer)}
        </Button>
      </div>
    </section>
  );
}
