// Deep import on purpose: several suites replace the whole "@repo/client"
// barrel with vi.mock, which would blank out the provider.
import { ServerUrlContext } from "@repo/client/src/providers/ClientProvider";
import { PreferencesProvider } from "@repo/client/src/providers/PreferencesProvider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type RenderOptions, type RenderResult, render } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { type ReactElement, type ReactNode, useState } from "react";

import { usePreferencesStore } from "@/hooks/use-preferences-store";

/** What `ClientProvider` would be configured with (`useServerUrl`). */
const TEST_SERVER_URL = "https://vault.example.com/trpc";

/**
 * Preferences are read deep in the tree (copy behaviour, reveal timeouts), so
 * every rendered component needs the provider even when the test itself does
 * not care about a preference. A fresh query client too: `StoreProvider` locks
 * through `useLock`, which clears it.
 */
function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <ServerUrlContext value={TEST_SERVER_URL}>
      <QueryClientProvider client={queryClient}>
        <PreferencesProvider store={usePreferencesStore()}>{children}</PreferencesProvider>
      </QueryClientProvider>
    </ServerUrlContext>
  );
}

export function renderWithProviders(ui: ReactElement, options?: RenderOptions): RenderResult {
  return render(ui, { wrapper: Providers, ...options });
}

/** Pasted, not typed: a field rated per keystroke (strength meter) outlasts the test limit under a full run. */
export async function fill(
  field: HTMLElement,
  value: string,
  user: Pick<UserEvent, "click" | "paste"> = userEvent,
) {
  await user.click(field);
  await user.paste(value);
}

export * from "@testing-library/react";
