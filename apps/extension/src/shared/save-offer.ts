import type { SaveChoice, SaveOfferView } from "./protocol";

/** What the save prompt and the popup ask for an offer. */
export function offerQuestion(offer: SaveOfferView): string {
  if (offer.kind === "choose") return `Update the password of which login for ${offer.host}?`;
  const who = offer.username ? ` as ${offer.username}` : "";
  return offer.kind === "update"
    ? `Update the password of ${offer.title}${who}?`
    : `Save the login for ${offer.host}${who}?`;
}

/** The label of the offer's button. */
export const offerAction = (offer: SaveOfferView) => (offer.kind === "save" ? "Save" : "Update");

/** The login a save of the offer updates (`chosen`: the one picked from a choice); none for a new one. */
export function offerRecordId(offer: SaveOfferView, chosen: string): string | undefined {
  if (offer.kind === "update") return offer.recordId;
  return offer.kind === "choose" && chosen !== "" ? chosen : undefined;
}

export const choiceLabel = ({ title, username }: SaveChoice) =>
  username ? `${title} (${username})` : title;
