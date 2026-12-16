import { TooltipProvider } from "@repo/ui/components/Tooltip";
import { applyStoredAccent, ThemeProvider } from "@repo/ui/providers/ThemeProvider";
import { createRoot } from "react-dom/client";
import { Popup } from "./Popup";
import "@repo/ui/styles/globals.css";

applyStoredAccent();

createRoot(document.getElementById("root")!).render(
  <ThemeProvider>
    <TooltipProvider>
      <Popup />
    </TooltipProvider>
  </ThemeProvider>,
);
