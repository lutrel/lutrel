import { AccentPicker } from "@repo/ui/complex-components/AccentPicker";
import { ThemeToggle } from "@repo/ui/complex-components/ThemeToggle";
import { ArrowLeftIcon } from "lucide-react";
import { IconButton } from "./IconButton";

/**
 * The web app's Settings → Appearance pickers on `ThemeProvider`: saved in the extension's own
 * localStorage, so per device and apart from the web app.
 */
export function AppearanceView({ onBack }: { onBack: () => void }) {
  return (
    <main className="flex flex-col gap-3 p-3">
      <header className="flex items-center gap-2">
        <IconButton label="Back" icon={<ArrowLeftIcon />} onClick={onBack} />
        <h1 className="font-bold font-display text-lg">Appearance</h1>
      </header>
      <section aria-label="Theme" className="flex items-center justify-between gap-2">
        <h2 className="font-medium text-sm">Theme</h2>
        <ThemeToggle />
      </section>
      <section aria-label="Accent" className="flex flex-col gap-2">
        <h2 className="font-medium text-sm">Accent</h2>
        <AccentPicker />
      </section>
    </main>
  );
}
