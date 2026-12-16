import { applyStoredAccent } from "@repo/ui/providers/ThemeProvider";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import App from "./app/App.tsx";
import { installDesktopShell, isQuickAccessWindow } from "./lib/desktop-shell";
import { preloadAllWhenIdle } from "./lib/lazy-preload";
import { registerServiceWorker } from "./register-sw";
import "@repo/ui/styles/globals.css";

applyStoredAccent();
installDesktopShell();

const root = createRoot(document.getElementById("root")!);

if (isQuickAccessWindow()) {
  // The window is transparent (tauri.conf.json): only the panel paints, over the window's own blur.
  for (const element of [document.documentElement, document.body])
    element.style.background = "transparent";
  // Its own chunk: the vault's routes stay out of the panel and the panel out of the web entry.
  void import("./app/QuickAccessApp").then(({ default: QuickAccessApp }) =>
    root.render(
      <StrictMode>
        <QuickAccessApp />
      </StrictMode>,
    ),
  );
} else {
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );

  registerServiceWorker();
  preloadAllWhenIdle();
}
