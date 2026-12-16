import type { PopupReply, PopupRequest } from "../shared/protocol";

/** Ask the background; it holds the auto-lock timer and starts the vault host when needed. */
export async function askBackground(request: PopupRequest): Promise<PopupReply> {
  const reply: PopupReply | undefined = await chrome.runtime.sendMessage({
    target: "background",
    request,
  });
  if (!reply) throw new Error("The extension's background gave no answer");
  return reply;
}
