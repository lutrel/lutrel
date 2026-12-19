// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSignOut } from "../src/hooks/use-sign-out";

// Real hook; the store, the lock and the server are replaced.
const store = vi.hoisted(() => ({
  current: () => ({ entry: { profileId: "p-alice" } }),
  remove: vi.fn(),
  saveSecretKey: vi.fn(),
}));
vi.mock("../src/providers/StoreProvider", () => ({ useStore: () => store }));
const lock = vi.hoisted(() => vi.fn());
vi.mock("../src/hooks/use-lock", () => ({ useLock: () => lock }));
vi.mock("../src/util/trpc", () => ({ useTRPCClient: () => ({}) }));
vi.mock("../src/util/end-server-session", () => ({ endServerSession: vi.fn() }));
vi.mock("@repo/store", async (importActual) => ({
  ...(await importActual<object>()),
  clearLoginBundle: vi.fn(async () => {}),
  clearAutofillEntries: vi.fn(async () => {}),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const unmounts: (() => void)[] = [];
afterEach(() => {
  for (const unmount of unmounts.splice(0)) act(unmount);
});

function renderSignOut() {
  const result = { current: undefined as unknown as ReturnType<typeof useSignOut> };
  function Probe() {
    result.current = useSignOut();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Probe)));
  unmounts.push(() => root.unmount());
  return result.current;
}

describe("useSignOut", () => {
  it("locks and keeps the profile's stored secret key (ADR 0008 D4)", async () => {
    const { signOut } = renderSignOut();

    await act(signOut);

    expect(lock).toHaveBeenCalledOnce();
    expect(store.saveSecretKey).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });
});
