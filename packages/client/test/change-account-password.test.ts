import { unwrapServerAccountKey } from "@repo/crypto";
import type { AccountKeyMaterial } from "@repo/schema";
import { secretsStore } from "@repo/store";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  changeAccountPassword,
  PasswordChangeFailedError,
  type PasswordChangeTRPCClient,
} from "../src/account/change-password";
import type { LoginSessionFn } from "../src/login";

// The OPAQUE and Argon2 steps are replaced: only the order of the server calls is under test.
const loginUser = vi.hoisted(() => vi.fn());
const exportKey = vi.hoisted(() => new Uint8Array(32));
vi.mock("../src/login", async (importActual) => ({
  ...(await importActual<object>()),
  loginUser,
}));
vi.mock("../src/opaque", () => ({
  opaqueInputFor: async () => "input",
  registerOpaque: async (
    _input: string,
    _email: string,
    send: (request: string) => Promise<{ attemptId: string }>,
  ) => ({ reply: await send("request"), registrationRecord: "record", exportKey }),
}));
vi.mock("../src/account/rekey-password-keys", () => ({
  wrapAccountKeyForPassword: async () => ({ passwordKekSalt: "device-only" }),
}));

const ALICE = { email: "alice@example.com", userId: "u-alice" };
const material = { userKeyPair: { publicKey: "pk" } } as unknown as AccountKeyMaterial;

const finish = vi.fn();
let calls: string[];
let trpc: PasswordChangeTRPCClient;

beforeEach(() => {
  secretsStore.lock();
  secretsStore.unlockWithAccountKey(new Uint8Array(32).fill(9));
  exportKey.fill(7);
  finish.mockReset();
  calls = [];
  loginUser.mockImplementation(async (_trpc, hold: LoginSessionFn) => {
    calls.push("login");
    await hold("s-fresh", new Uint8Array(32).fill(1), new Uint8Array(32).fill(2));
    return { userId: ALICE.userId };
  });
  const record =
    <T>(name: string, answer: T) =>
    async () => {
      calls.push(name);
      return answer;
    };
  trpc = {
    login: { logout: { mutate: record("logout", {}) } },
    user: {
      startPasswordChange: { mutate: record("startPasswordChange", { attemptId: "a-1" }) },
      finishPasswordChange: {
        mutate: async (input: unknown) => {
          finish(input);
          return await record("finishPasswordChange", { ok: true })();
        },
      },
    },
  } as unknown as PasswordChangeTRPCClient;
});

describe("changeAccountPassword", () => {
  it("runs beforeLogin before the fresh login, which ends the old session", async () => {
    const attach = vi.fn<LoginSessionFn>(async () => void calls.push("attach"));

    await changeAccountPassword(
      trpc,
      attach,
      ALICE,
      material,
      "current password",
      "a brand new password",
      undefined,
      async () => void calls.push("beforeLogin"),
    );

    expect(calls).toEqual([
      "beforeLogin",
      "login",
      "attach",
      "startPasswordChange",
      "finishPasswordChange",
    ]);
  });

  it("sends the record with the server's wrap, and keeps the export key and the device's wrap", async () => {
    const changed = await changeAccountPassword(
      trpc,
      async () => {},
      ALICE,
      material,
      "current password",
      "a brand new password",
    );

    expect(changed).toEqual({ passwordKekSalt: "device-only", userKeyPair: { publicKey: "pk" } });
    const [input] = finish.mock.calls[0]!;
    expect(Object.keys(input).sort()).toEqual(["attemptId", "registrationRecord", "serverKeyWrap"]);
    expect(Object.keys(input.serverKeyWrap).sort()).toEqual([
      "accountKeyEncryptionNonce",
      "encryptedAccountKey",
    ]);
    const key = await unwrapServerAccountKey(new Uint8Array(32).fill(7), input.serverKeyWrap);
    expect(key).toEqual(new Uint8Array(32).fill(9));
    expect(exportKey).toEqual(new Uint8Array(32));
  });

  it("wipes the export key and sends nothing when the vault was locked meanwhile", async () => {
    const attach = vi.fn<LoginSessionFn>(async () => secretsStore.lock());

    await expect(
      changeAccountPassword(trpc, attach, ALICE, material, "current password", "new password"),
    ).rejects.toThrow();

    expect(finish).not.toHaveBeenCalled();
    expect(exportKey).toEqual(new Uint8Array(32));
  });

  it("leaves no session attached when attaching the fresh one fails after the old one ended", async () => {
    await secretsStore.unlockSession(
      "s-old",
      new Uint8Array(32).fill(3),
      new Uint8Array(32).fill(4),
    );
    const attach = vi.fn<LoginSessionFn>(async () => {
      throw new Error("not attached");
    });

    await expect(
      changeAccountPassword(trpc, attach, ALICE, material, "current password", "new password"),
    ).rejects.not.toBeInstanceOf(PasswordChangeFailedError);

    expect(calls).toEqual(["login", "logout"]);
    expect(secretsStore.hasServerSession).toBe(false);
  });
});
