import { WebsiteIconsContext } from "@repo/ui-shared";
import type { ReactNode } from "react";
import { useWebsiteIconsPreference } from "../hooks/use-website-icons";
import type { PreferencesStore } from "../preferences/PreferencesStore";
import { PreferencesContext } from "./preferences-context";

export { usePreferences } from "./preferences-context";

type PreferencesProviderProps = {
  store: PreferencesStore;
  children: ReactNode;
};

export function PreferencesProvider({ store, children }: PreferencesProviderProps) {
  return (
    <PreferencesContext value={store}>
      <WebsiteIcons>{children}</WebsiteIcons>
    </PreferencesContext>
  );
}

function WebsiteIcons({ children }: { children: ReactNode }) {
  const [enabled] = useWebsiteIconsPreference();
  return <WebsiteIconsContext value={enabled}>{children}</WebsiteIconsContext>;
}
