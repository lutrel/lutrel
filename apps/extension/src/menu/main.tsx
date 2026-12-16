import { applyStoredAccent, ThemeProvider } from "@repo/ui/providers/ThemeProvider";
import { createRoot } from "react-dom/client";
import type { MenuReply, MenuRequest } from "../shared/protocol";
import { Menu } from "./Menu";
import "@repo/ui/styles/globals.css";

applyStoredAccent();

const token = decodeURIComponent(location.hash.slice(1));

async function send(request: MenuRequest): Promise<MenuReply | undefined> {
  return (await chrome.runtime.sendMessage({ target: "background", menu: request })) as
    | MenuReply
    | undefined;
}

createRoot(document.getElementById("root")!).render(
  <ThemeProvider>
    <Menu token={token} send={send} />
  </ThemeProvider>,
);
