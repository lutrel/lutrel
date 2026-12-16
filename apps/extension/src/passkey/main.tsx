import { applyStoredAccent, ThemeProvider } from "@repo/ui/providers/ThemeProvider";
import { createRoot } from "react-dom/client";
import type { PasskeyReply, PasskeyRequest } from "../shared/protocol";
import { PasskeyPrompt } from "./PasskeyPrompt";
import "@repo/ui/styles/globals.css";

applyStoredAccent();

const token = decodeURIComponent(location.hash.slice(1));

async function send(request: PasskeyRequest): Promise<PasskeyReply | undefined> {
  return (await chrome.runtime.sendMessage({ target: "background", passkey: request })) as
    | PasskeyReply
    | undefined;
}

createRoot(document.getElementById("root")!).render(
  <ThemeProvider>
    <PasskeyPrompt token={token} send={send} />
  </ThemeProvider>,
);
