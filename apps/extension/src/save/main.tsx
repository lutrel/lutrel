import { applyStoredAccent, ThemeProvider } from "@repo/ui/providers/ThemeProvider";
import { createRoot } from "react-dom/client";
import type { SaveReply, SaveRequest } from "../shared/protocol";
import { SavePrompt } from "./SavePrompt";
import "@repo/ui/styles/globals.css";

applyStoredAccent();

const token = decodeURIComponent(location.hash.slice(1));

async function send(request: SaveRequest): Promise<SaveReply | undefined> {
  return (await chrome.runtime.sendMessage({ target: "background", save: request })) as
    | SaveReply
    | undefined;
}

createRoot(document.getElementById("root")!).render(
  <ThemeProvider>
    <SavePrompt token={token} send={send} />
  </ThemeProvider>,
);
