// @vitest-environment jsdom
import { generateDeviceLoginKeyPair } from "@repo/crypto";
import { toBase64 } from "@repo/util";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DROP_GRACE_MS, PREPARED_MAX_AGE_MS, useDeviceLogin } from "../src/hooks/use-device-login";

const startDeviceLogin = vi.hoisted(() => vi.fn());
vi.mock("../src/util/trpc", () => ({
  useTRPC: () => ({}),
  useTRPCClient: () => ({ login: { startDeviceLogin: { mutate: startDeviceLogin } } }),
}));
vi.mock("../src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => ({ forgetQuickUnlock: vi.fn() }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const serverKeys = generateDeviceLoginKeyPair();
const started = () => ({
  attemptId: crypto.randomUUID(),
  nonce: toBase64(new Uint8Array(32).fill(7)),
  serverPublicKey: toBase64(serverKeys.publicKey),
});

const unmounts: (() => void)[] = [];
function renderDeviceLogin() {
  const result = { current: undefined as unknown as ReturnType<typeof useDeviceLogin> };
  function Probe() {
    result.current = useDeviceLogin();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Probe)));
  unmounts.push(() => root.unmount());
  return result.current;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  startDeviceLogin.mockReset();
  startDeviceLogin.mockImplementation(async () => started());
});

afterEach(() => {
  renderDeviceLogin().drop();
  vi.runAllTimers();
  for (const unmount of unmounts.splice(0)) act(unmount);
  vi.useRealTimers();
});

describe("useDeviceLogin", () => {
  it("makes one startDeviceLogin request when prepared twice for the same credential", async () => {
    const deviceLogin = renderDeviceLogin();
    deviceLogin.prepare("credential-1");
    deviceLogin.prepare("credential-1");

    const login = await deviceLogin.take("credential-1");
    expect(login).toBeDefined();
    expect(startDeviceLogin).toHaveBeenCalledTimes(1);
  });

  it("keeps a dropped login for a remount that prepares it again", async () => {
    renderDeviceLogin().prepare("credential-1");
    renderDeviceLogin().drop();
    vi.advanceTimersByTime(DROP_GRACE_MS - 1);
    const remounted = renderDeviceLogin();
    remounted.prepare("credential-1");

    vi.advanceTimersByTime(DROP_GRACE_MS);
    expect(await remounted.take("credential-1")).toBeDefined();
    expect(startDeviceLogin).toHaveBeenCalledTimes(1);
  });

  it("discards a dropped login after the grace, so the next prepare starts anew", async () => {
    const deviceLogin = renderDeviceLogin();
    deviceLogin.prepare("credential-1");
    deviceLogin.drop();
    vi.advanceTimersByTime(DROP_GRACE_MS);

    deviceLogin.prepare("credential-1");
    expect(startDeviceLogin).toHaveBeenCalledTimes(2);
  });

  it("starts anew for another credential, a stale login or a failed start", async () => {
    const deviceLogin = renderDeviceLogin();
    deviceLogin.prepare("credential-1");
    deviceLogin.prepare("credential-2");
    expect(startDeviceLogin).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(PREPARED_MAX_AGE_MS);
    deviceLogin.prepare("credential-2");
    expect(startDeviceLogin).toHaveBeenCalledTimes(3);

    startDeviceLogin.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    deviceLogin.prepare("credential-3");
    await vi.waitFor(() => expect(startDeviceLogin).toHaveBeenCalledTimes(4));
    await Promise.resolve();
    await Promise.resolve();
    deviceLogin.prepare("credential-3");
    expect(startDeviceLogin).toHaveBeenCalledTimes(5);
  });

  it("starts a new login when taking after a prepare for another credential", async () => {
    const deviceLogin = renderDeviceLogin();
    deviceLogin.prepare("credential-1");
    expect(await deviceLogin.take("credential-2")).toBeDefined();
    expect(startDeviceLogin).toHaveBeenNthCalledWith(2, { credentialId: "credential-2" });
  });
});
