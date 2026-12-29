import { deviceLoginChallenge, encapsulateDeviceLogin, genKey } from "@repo/crypto";
import { accountEventsTable, db, usersTable } from "@repo/db";
import { SECOND_FACTOR_EXPIRED } from "@repo/schema";
import { fromBase64, toBase64 } from "@repo/util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { metricsRegistry } from "../../src/metrics";
import { redis } from "../../src/redis";
import { revokeUserSessions, userSessionIds } from "../../src/util/redis-utils";
import { truncateAll } from "../setup/db-helpers";
import { fakeAuthenticator } from "../setup/fake-authenticator";
import { clientStartLogin } from "../setup/opaque-client";
import { buildTestContext } from "../setup/test-context";
import {
  callSigned,
  createCaller,
  enableTwoFactor,
  loginAndGetAuthKey,
  register,
} from "./_helpers";

// The hook runs revokeUserSessions right before the login's session is stored: a cut-off set
// after the first isLoginRevoked check, with no timing (docs/architecture/auth.md, Login).
const race = vi.hoisted(() => ({
  beforeSetSession: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("../../src/util/redis-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/util/redis-utils")>();
  return {
    ...actual,
    setSession: async (...args: Parameters<typeof actual.setSession>) => {
      const hook = race.beforeSetSession;
      race.beforeSetSession = undefined;
      await hook?.();
      return await actual.setSession(...args);
    },
  };
});

const email = "alice@example.com";
const password = "correct horse battery staple";

beforeEach(async () => {
  await truncateAll();
  await redis.flushall();
  race.beforeSetSession = undefined;
});

async function userId() {
  const [user] = await db.select({ userId: usersTable.userId }).from(usersTable);
  return user!.userId;
}

/** Revoke the user's sessions at the moment the next login stores its session. */
async function revokeBeforeNextSession() {
  const id = await userId();
  race.beforeSetSession = () => revokeUserSessions(id);
}

async function counterValue(name: string, labels: Record<string, string>): Promise<number> {
  const metric = metricsRegistry.getSingleMetric(name);
  if (!metric) return 0;
  const { values } = await metric.get();
  return values
    .filter((v) => Object.entries(labels).every(([key, value]) => v.labels[key] === value))
    .reduce((sum, v) => sum + v.value, 0);
}

async function loginEvents() {
  const rows = await db.select({ type: accountEventsTable.type }).from(accountEventsTable);
  return rows.filter((r) => r.type === "login" || r.type === "device_login").length;
}

/** The race left nothing behind: no session stored, none listed, no success recorded. */
async function expectNoSession(before: { events: number; logins: number }, method: string) {
  expect(await redis.keys("session:*")).toEqual([]);
  expect(await userSessionIds(await userId())).toEqual([]);
  expect(await loginEvents()).toBe(before.events);
  expect(await counterValue("lutrel_logins_total", { method })).toBe(before.logins);
}

async function snapshot(method: string) {
  return {
    events: await loginEvents(),
    logins: await counterValue("lutrel_logins_total", { method }),
  };
}

/** startLogin and the client's finish; `finish` sends finishLogin. */
async function startPasswordLogin() {
  const caller = createCaller(buildTestContext(undefined));
  const started = await clientStartLogin(password, email);
  const { loginResponse, attemptId } = await caller.login.startLogin({
    email,
    startLoginRequest: started.startLoginRequest,
  });
  const result = await started.finish(loginResponse);
  if (!result) throw new Error("OPAQUE authFinish failed");
  return () =>
    caller.login.finishLogin({
      email,
      attemptId,
      finishLoginRequest: result.finishLoginRequest,
      authSalt: toBase64(genKey()),
    });
}

describe("login racing a password change (real Postgres + Redis)", () => {
  it("password login: refused as if revoked before finishLogin, no session", async () => {
    await register(email, password);
    const revokedEarly = await startPasswordLogin();
    await revokeUserSessions(await userId());
    const early = await revokedEarly().catch((err: unknown) => err);
    expect(early).toMatchObject({ code: "UNAUTHORIZED" });

    const finish = await startPasswordLogin();
    const before = await snapshot("password");
    await revokeBeforeNextSession();
    const late = await finish().catch((err: unknown) => err);

    expect(late).toMatchObject({ code: "UNAUTHORIZED", message: (early as Error).message });
    await expectNoSession(before, "password");
  });

  it("two-factor login: refused as for a revoked challenge, no session", async () => {
    await register(email, password);
    const { backupCodes } = await enableTwoFactor(await loginAndGetAuthKey(email, password));
    const finished = await (await startPasswordLogin())();
    if (!("secondFactorRequired" in finished)) throw new Error("expected a challenge");

    const before = await snapshot("password");
    await revokeBeforeNextSession();
    const caller = createCaller(buildTestContext(undefined));
    await expect(
      caller.login.verifySecondFactor({ challengeId: finished.challengeId, code: backupCodes[0]! }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED", message: SECOND_FACTOR_EXPIRED });
    await expectNoSession(before, "password");
  });

  it("device login: refused as a revoked device login, no session", async () => {
    await register(email, password);
    const session = await loginAndGetAuthKey(email, password);
    const authenticator = fakeAuthenticator();
    const enrollInput = {
      credentialId: authenticator.credentialId,
      publicKey: authenticator.publicKey,
      algorithm: authenticator.algorithm,
    };
    await (
      await callSigned(
        session.sessionId,
        session.authKey,
        "mutation",
        "user.registerDeviceCredential",
        enrollInput,
      )
    ).user.registerDeviceCredential(enrollInput);

    const caller = createCaller(buildTestContext(undefined, "Laptop"));
    const started = await caller.login.startDeviceLogin({
      credentialId: authenticator.credentialId,
    });
    const serverPublicKey = fromBase64(started.serverPublicKey);
    const { ciphertext } = encapsulateDeviceLogin(serverPublicKey);
    const challenge = deviceLoginChallenge(fromBase64(started.nonce), serverPublicKey, ciphertext);
    const before = await snapshot("device");
    await revokeBeforeNextSession();
    await expect(
      caller.login.finishDeviceLogin({
        attemptId: started.attemptId,
        clientCiphertext: toBase64(ciphertext),
        ...authenticator.assert(challenge),
        authSalt: toBase64(genKey()),
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "invalid device credential" });
    await expectNoSession(before, "device");
  });
});
