import { SessionContext } from "@repo/client";
import type { LocalProfile } from "@repo/store";
import userEvent from "@testing-library/user-event";
import type { ContextType } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { authPaths } from "@/app/route-paths";
import { createFakeStore, profileEntry } from "@/test/fake-store";
import { renderWithProviders, screen, waitFor } from "@/test/render";
import LoginPage from "./LoginPage";
import AuthRoutes from "./routes";

const store = createFakeStore();
vi.mock("@repo/client/src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store,
}));
vi.mock("@repo/client/src/hooks/use-app-config", () => ({
  useAppConfig: () => ({ registrationEnabled: true, isLoading: false }),
}));
vi.mock("@repo/client/src/util/trpc", () => ({
  useTRPC: () => ({}),
  useTRPCClient: () => ({}),
}));
vi.mock("@/hooks/use-storage-persistent", () => ({ useStoragePersistent: vi.fn(() => true) }));
const demoVault = vi.hoisted(() => ({
  startDemo: vi.fn(async () => undefined),
  continueDemo: vi.fn(async () => true),
}));
vi.mock("@repo/client/src/hooks/use-demo-vault", async (importActual) => ({
  ...(await importActual<object>()),
  useDemoVault: () => demoVault,
}));

const DEMO: LocalProfile = { profileId: "p-demo", mode: "local", email: null, userId: null };
const locked = { vaultUnlocked: false } as ContextType<typeof SessionContext>;

function renderAt(path: string, ui = <AuthRoutes />) {
  const location = memoryLocation({ path, record: true });
  renderWithProviders(
    <SessionContext.Provider value={locked}>
      <Router hook={location.hook} searchHook={location.searchHook}>
        {ui}
      </Router>
    </SessionContext.Provider>,
  );
  return location;
}

beforeEach(() => {
  localStorage.clear();
  store.loaded = true;
  store.profiles = [];
  store.profile = null;
  store.accountKeyMaterial = null;
  demoVault.startDemo.mockClear();
  demoVault.continueDemo.mockClear();
});

const demoEntry = () => ({ ...profileEntry(DEMO, "Demo vault"), demo: true });

describe("the demo route", () => {
  it("starts a demo right away on a device without one", async () => {
    renderAt(authPaths.demo);
    await waitFor(() => expect(demoVault.startDemo).toHaveBeenCalledTimes(1));
  });

  it("opens this device's demo vault to continue it or start over", async () => {
    store.profiles = [demoEntry()];
    store.profile = DEMO;
    store.accountKeyMaterial = {} as typeof store.accountKeyMaterial;
    renderAt(authPaths.demo);

    await userEvent.click(await screen.findByRole("button", { name: /Continue demo/ }));
    expect(demoVault.continueDemo).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: /Start a new demo/ }));
    expect(demoVault.startDemo).toHaveBeenCalledTimes(1);
  });

  it("picks the demo vault when another one is active", async () => {
    const other: LocalProfile = { ...DEMO, profileId: "p-other" };
    store.profiles = [profileEntry(other, "Mine"), demoEntry()];
    store.profile = other;
    renderAt(authPaths.demo);
    await waitFor(() => expect(store.selectProfile).toHaveBeenCalledWith(DEMO.profileId));
    expect(demoVault.startDemo).not.toHaveBeenCalled();
  });

  it("the unlock of a demo vault continues it or starts over, without a password", async () => {
    store.profiles = [demoEntry()];
    store.profile = DEMO;
    store.accountKeyMaterial = {} as typeof store.accountKeyMaterial;
    renderAt(authPaths.unlock, <LoginPage />);

    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(screen.queryByText(/Forgot password/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /Continue demo/ }));
    expect(demoVault.continueDemo).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: /Start a new demo/ }));
    expect(demoVault.startDemo).toHaveBeenCalledTimes(1);
  });
});
