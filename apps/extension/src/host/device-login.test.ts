import {
  type ConnectResult,
  DeviceLoginRejectedError,
  type PendingDeviceLogin,
} from "@repo/client";
import { describe, expect, it, vi } from "vitest";
import { createDeviceLogins, type DeviceLoginDeps } from "./device-login";

const ASSERTION = { authenticatorData: "YQ==", clientDataJSON: "Yg==", signature: "Yw==" };
const noCode = async () => null;

function pendingLogin(challenge = new Uint8Array([1, 2, 3])) {
  const login = {
    challenge,
    startedAt: 0,
    finish: vi.fn(async () => ({}) as Awaited<ReturnType<PendingDeviceLogin["finish"]>>),
    discard: vi.fn(),
  } satisfies PendingDeviceLogin;
  return login;
}

function fakeDeps(result: ConnectResult = "online") {
  const login = pendingLogin();
  const deps = {
    start: vi.fn<DeviceLoginDeps["start"]>(async () => login),
    connect: vi.fn<DeviceLoginDeps["connect"]>(async (serverLogin) => {
      await serverLogin(vi.fn(), "me@example.com", noCode);
      return result;
    }),
    forget: vi.fn<DeviceLoginDeps["forget"]>(async () => {}),
  };
  return { deps, login };
}

describe("createDeviceLogins", () => {
  it("starts a login for the prompt and finishes it with the assertion once the vault is open", async () => {
    const { deps, login } = fakeDeps();
    const logins = createDeviceLogins(deps);

    expect(await logins.begin("p1", "cred")).toEqual(new Uint8Array([1, 2, 3]));
    expect(deps.start).toHaveBeenCalledWith("cred");

    expect(await logins.finish("p1", "cred", ASSERTION, noCode)).toBe("online");
    expect(login.finish).toHaveBeenCalledWith(
      ASSERTION,
      expect.any(Function),
      "me@example.com",
      noCode,
    );
    expect(login.discard).toHaveBeenCalled();
    expect(deps.forget).not.toHaveBeenCalled();
  });

  it("finishes nothing without an assertion, for another credential, or twice", async () => {
    const { deps, login } = fakeDeps();
    const logins = createDeviceLogins(deps);

    await logins.begin("p1", "cred");
    expect(await logins.finish("p1", "cred", undefined, noCode)).toBeUndefined();
    expect(login.discard).toHaveBeenCalled();

    await logins.begin("p1", "cred");
    expect(await logins.finish("p1", "other", ASSERTION, noCode)).toBeUndefined();
    expect(await logins.finish("p1", "cred", ASSERTION, noCode)).toBeUndefined();
    expect(deps.connect).not.toHaveBeenCalled();
  });

  it("drops the previous login when a new prompt starts one", async () => {
    const { deps, login } = fakeDeps();
    const logins = createDeviceLogins(deps);
    await logins.begin("p1", "cred");
    const next = pendingLogin(new Uint8Array([4]));
    deps.start.mockResolvedValueOnce(next);

    expect(await logins.begin("p1", "cred")).toEqual(new Uint8Array([4]));
    expect(login.discard).toHaveBeenCalled();
    expect(next.discard).not.toHaveBeenCalled();
  });

  it("unlocks offline when the server can't be reached, keeping the enrollment", async () => {
    const { deps } = fakeDeps();
    deps.start.mockRejectedValueOnce(new Error("offline"));
    const logins = createDeviceLogins(deps);

    expect(await logins.begin("p1", "cred")).toBeUndefined();
    expect(await logins.finish("p1", "cred", undefined, noCode)).toBeUndefined();
    expect(deps.forget).not.toHaveBeenCalled();
  });

  it("forgets an enrollment whose credential the server refuses, at the start or at the finish", async () => {
    const refusedAtStart = fakeDeps();
    refusedAtStart.deps.start.mockRejectedValueOnce(new DeviceLoginRejectedError());
    const first = createDeviceLogins(refusedAtStart.deps);
    expect(await first.begin("p1", "cred")).toBeUndefined();
    expect(await first.finish("p1", "cred", undefined, noCode)).toBe("rejected");
    expect(refusedAtStart.deps.forget).toHaveBeenCalledWith("p1");

    const refused = fakeDeps("rejected");
    const second = createDeviceLogins(refused.deps);
    await second.begin("p1", "cred");
    expect(await second.finish("p1", "cred", ASSERTION, noCode)).toBe("rejected");
    expect(refused.deps.forget).toHaveBeenCalledWith("p1");
  });

  it("keeps the enrollment when the login only needed a code", async () => {
    const { deps } = fakeDeps("second_factor");
    const logins = createDeviceLogins(deps);
    await logins.begin("p1", "cred");
    expect(await logins.finish("p1", "cred", ASSERTION, noCode)).toBe("second_factor");
    expect(deps.forget).not.toHaveBeenCalled();
  });
});
