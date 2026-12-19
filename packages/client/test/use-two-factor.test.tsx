// @vitest-environment jsdom
import { generateSecretKey } from "@repo/crypto";
import { secretsStore } from "@repo/store";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ContextType, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTwoFactor } from "../src/hooks/use-two-factor";
import type { SecondFactorPrompt } from "../src/login";
import { SessionContext } from "../src/providers/SessionProvider";

// Real hook; the store, the fresh login and the server are replaced.
const store = vi.hoisted(() => ({
  active: null as unknown,
  current: () => store.active,
  loadSecretKey: vi.fn(async (): Promise<Uint8Array | null> => null),
}));
vi.mock("../src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store,
}));
const trpcClient = vi.hoisted(() => ({
  user: {
    twoFactorStatus: { query: vi.fn(async () => ({ enabled: false, backupCodesLeft: 0 })) },
    startTotpEnrollment: { mutate: vi.fn(async () => ({ uri: "otpauth://x", secret: "S" })) },
  },
}));
vi.mock("../src/util/trpc", () => ({ useTRPC: () => ({}), useTRPCClient: () => trpcClient }));
const freshLogin = vi.hoisted(() => vi.fn());
vi.mock("../src/account/change-password", async (importActual) => ({
  ...(await importActual<object>()),
  freshLogin,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ALICE = { profileId: "p-alice", mode: "linked", email: "alice@example.com", userId: "u-a" };
const unmounts: (() => void)[] = [];

function renderTwoFactor() {
  const result = { current: undefined as unknown as ReturnType<typeof useTwoFactor> };
  function Probe() {
    result.current = useTwoFactor(vi.fn<SecondFactorPrompt>());
    return null;
  }
  const session = { mode: "online", networkOffline: false, attachServer: vi.fn() };
  const root = createRoot(document.createElement("div"));
  act(() =>
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(
          SessionContext.Provider,
          { value: session as unknown as ContextType<typeof SessionContext> },
          createElement(Probe),
        ),
      ),
    ),
  );
  unmounts.push(() => root.unmount());
  return result;
}

beforeEach(() => {
  store.active = { entry: { profileId: ALICE.profileId }, profile: ALICE };
  vi.spyOn(secretsStore, "isVaultUnlocked", "get").mockReturnValue(true);
  vi.spyOn(secretsStore, "hasServerSession", "get").mockReturnValue(true);
});

afterEach(() => {
  for (const unmount of unmounts.splice(0)) act(unmount);
  vi.restoreAllMocks();
});

describe("useTwoFactor", () => {
  it("signs in afresh with the stored secret key, wiped afterwards", async () => {
    const stored = generateSecretKey();
    store.loadSecretKey.mockImplementationOnce(async () => stored.slice());
    let seen: Uint8Array | undefined;
    freshLogin.mockImplementationOnce(async (...args: unknown[]) => {
      seen = (args[6] as Uint8Array).slice();
    });
    const result = renderTwoFactor();

    await act(async () => {
      expect(await result.current.startEnrollment("pw")).toEqual({
        uri: "otpauth://x",
        secret: "S",
      });
    });

    expect(store.loadSecretKey).toHaveBeenCalledWith(ALICE.profileId);
    expect(seen).toEqual(stored);
    expect((freshLogin.mock.calls[0]![6] as Uint8Array).every((b) => b === 0)).toBe(true);
  });
});
