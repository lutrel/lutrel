import { genKey } from "@repo/crypto";
import { accountEventsTable, db, usersTable } from "@repo/db";
import { nonCanonicalBase64, withSpareBits } from "@repo/schema/testing/non-canonical";
import { toBase64, UUIDV4_RE } from "@repo/util";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { enableTwoFactor, loginAndGetAuthKey } from "../../test/integration/_helpers";
import { truncateAll } from "../../test/setup/db-helpers";
import { clientStartLogin, clientStartRegistration } from "../../test/setup/opaque-client";
import { deriveAuthKey, signRequest } from "../../test/setup/signed-request";
import { buildTestContext } from "../../test/setup/test-context";
import { buildRegistrationKeys } from "../../test/setup/user-keys";
import { metricsRegistry } from "../metrics";
import { redis } from "../redis";
import { appRouter } from "../router";
import { createCallerFactory } from "../trpc";
import { backgroundSettled } from "../util/background";
import { LOGIN_FREE_ATTEMPTS, revokeUserSessions } from "../util/redis-utils";

// Runs once, right before the next session is stored: after the first isLoginRevoked check.
const race = vi.hoisted(() => ({
  beforeSetSession: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("../util/redis-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../util/redis-utils")>();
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

const createCaller = createCallerFactory(appRouter);

async function register(email: string, password: string) {
  const caller = createCaller(buildTestContext(undefined));
  const started = await clientStartRegistration(password, email);
  const { registrationResponse } = await caller.register.startRegistration({
    email,
    registrationRequest: started.registrationRequest,
  });
  const { registrationRecord, exportKey } = await started.finish(registrationResponse);
  const { userKeys, personalVault, userKeyPair } = await buildRegistrationKeys(exportKey);
  await caller.register.finishRegistration({
    email,
    registrationRecord,
    userKeys,
    personalVault,
    userKeyPair,
  });
}

beforeEach(async () => {
  await truncateAll();
  await redis.flushall();
  race.beforeSetSession = undefined;
});

async function user() {
  const [row] = await db
    .select({ userId: usersTable.userId, emailHash: usersTable.emailHash })
    .from(usersTable);
  return row!;
}

/** Revoke the user's sessions at the moment the next login stores its session. */
async function revokeBeforeNextSession() {
  const { userId } = await user();
  race.beforeSetSession = () => revokeUserSessions(userId);
}

async function throttleCount() {
  return await redis.get(`loginthrottle:${(await user()).emailHash}`);
}

async function counterValue(name: string, labels: Record<string, string>): Promise<number> {
  const metric = metricsRegistry.getSingleMetric(name);
  if (!metric) return 0;
  const { values } = await metric.get();
  const match = values.find((v) =>
    Object.entries(labels).every(([key, value]) => v.labels[key] === value),
  );
  return match?.value ?? 0;
}

const AUTH_SALT = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

/** Full client-side login; returns the finishLogin result or null if OPAQUE failed client-side. */
async function login(email: string, password: string) {
  const caller = createCaller(buildTestContext(undefined));
  const started = await clientStartLogin(password, email);
  const { loginResponse, attemptId } = await caller.login.startLogin({
    email,
    startLoginRequest: started.startLoginRequest,
  });
  const result = await started.finish(loginResponse);
  if (!result) return null;
  return caller.login.finishLogin({
    email,
    attemptId,
    finishLoginRequest: result.finishLoginRequest,
    authSalt: AUTH_SALT,
  });
}

describe("loginRouter — edge cases", () => {
  const email = "alice@example.com";
  const password = "correct horse battery staple";

  it("finishLogin → UNAUTHORIZED when sessions were revoked after startLogin", async () => {
    await register(email, password);
    const caller = createCaller(buildTestContext(undefined));
    const started = await clientStartLogin(password, email);
    const { loginResponse, attemptId } = await caller.login.startLogin({
      email,
      startLoginRequest: started.startLoginRequest,
    });
    const result = await started.finish(loginResponse);
    if (!result) throw new Error("OPAQUE authFinish failed");
    // Password changed or recovered in between: the old password's login is dead.
    const [user] = await db.select({ userId: usersTable.userId }).from(usersTable);
    await revokeUserSessions(user!.userId);

    await expect(
      caller.login.finishLogin({
        email,
        attemptId,
        finishLoginRequest: result.finishLoginRequest,
        authSalt: AUTH_SALT,
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    const loginLabels = { method: "password", second_factor: "false" };
    const loginsBefore = await counterValue("lutrel_logins_total", loginLabels);
    expect(await login(email, password)).toHaveProperty("sessionId");
    expect(await counterValue("lutrel_logins_total", loginLabels)).toBe(loginsBefore + 1);
  });

  it("a password login refused once its session is stored keeps the throttle", async () => {
    await register(email, password);
    await revokeBeforeNextSession();
    await expect(login(email, password)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(await throttleCount()).toBe("1");

    expect(await login(email, password)).toHaveProperty("sessionId");
    expect(await throttleCount()).toBeNull();
  });

  it("a second-factor login refused once its session is stored keeps the throttle", async () => {
    await register(email, password);
    const { backupCodes } = await enableTwoFactor(await loginAndGetAuthKey(email, password));
    const finished = await login(email, password);
    if (!finished || !("secondFactorRequired" in finished)) throw new Error("no challenge");

    await revokeBeforeNextSession();
    const caller = createCaller(buildTestContext(undefined));
    await expect(
      caller.login.verifySecondFactor({
        challengeId: finished.challengeId,
        code: backupCodes[0]!,
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    // The password's start and the code's claim.
    expect(await throttleCount()).toBe("2");

    const again = await login(email, password);
    if (!again || !("secondFactorRequired" in again)) throw new Error("no challenge");
    await caller.login.verifySecondFactor({
      challengeId: again.challengeId,
      code: backupCodes[1]!,
    });
    expect(await throttleCount()).toBeNull();
  });

  it("finishLogin → UNAUTHORIZED with the wrong password", async () => {
    await register(email, password);
    const caller = createCaller(buildTestContext(undefined));
    const started = await clientStartLogin("WRONG-PASSWORD", email);
    const { loginResponse, attemptId } = await caller.login.startLogin({
      email,
      startLoginRequest: started.startLoginRequest,
    });
    const result = await started.finish(loginResponse);
    // OPAQUE may reject client-side (null return) or server-side — both are correct.
    if (!result) return;
    await expect(
      caller.login.finishLogin({
        email,
        attemptId,
        finishLoginRequest: result.finishLoginRequest,
        authSalt: AUTH_SALT,
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("tracks the failure event it writes without awaiting", async () => {
    await register(email, password);
    const caller = createCaller(buildTestContext(undefined));
    const attempt = async () => {
      const started = await clientStartLogin(password, email);
      const { loginResponse, attemptId } = await caller.login.startLogin({
        email,
        startLoginRequest: started.startLoginRequest,
      });
      const result = await started.finish(loginResponse);
      if (!result) throw new Error("OPAQUE authFinish failed");
      return { attemptId, finishLoginRequest: result.finishLoginRequest };
    };
    const { attemptId } = await attempt();
    // Another attempt's proof: well-formed, and refused by the server.
    const { finishLoginRequest } = await attempt();
    await backgroundSettled();

    let settled = false;
    let waiting: Promise<void> | undefined;
    // The lock holds the event's insert back until the transaction ends.
    await db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE "account_events" IN SHARE MODE`);
      await expect(
        caller.login.finishLogin({ email, attemptId, finishLoginRequest, authSalt: AUTH_SALT }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      waiting = backgroundSettled().then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(settled).toBe(false);
    });

    await waiting;
    const events = await db
      .select({ type: accountEventsTable.type })
      .from(accountEventsTable)
      .where(eq(accountEventsTable.type, "login_failed"));
    expect(events).toHaveLength(1);
  });

  it("startLogin → BAD_REQUEST on malformed input (Zod)", async () => {
    const caller = createCaller(buildTestContext(undefined));
    await expect(
      // @ts-expect-error — deliberately bypassing input type to test runtime validation.
      caller.login.startLogin({ email: "not-an-email", startLoginRequest: 42 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("startLogin and finishLogin → BAD_REQUEST on a non-canonical OPAQUE message", async () => {
    await register(email, password);
    const caller = createCaller(buildTestContext(undefined));
    const started = await clientStartLogin(password, email);
    await expect(
      caller.login.startLogin({
        email,
        startLoginRequest: nonCanonicalBase64(started.startLoginRequest),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const { loginResponse, attemptId } = await caller.login.startLogin({
      email,
      startLoginRequest: started.startLoginRequest,
    });
    const result = await started.finish(loginResponse);
    if (!result) throw new Error("client-side OPAQUE failed");
    const finishInput = { email, attemptId, authSalt: AUTH_SALT };
    await expect(
      caller.login.finishLogin({
        ...finishInput,
        finishLoginRequest: nonCanonicalBase64(withSpareBits(result.finishLoginRequest)),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // Rejected before the attempt was taken: the canonical message still logs in.
    const done = await caller.login.finishLogin({
      ...finishInput,
      finishLoginRequest: result.finishLoginRequest,
    });
    expect(done).toHaveProperty("sessionId");
  });
});

describe("loginRouter — user enumeration", () => {
  const password = "correct horse battery staple";

  it("startLogin answers an unknown email with a well-formed KE2, like a known one", async () => {
    await register("alice@example.com", password);
    const caller = createCaller(buildTestContext(undefined));

    const known = await caller.login.startLogin({
      email: "alice@example.com",
      startLoginRequest: (await clientStartLogin(password, "alice@example.com")).startLoginRequest,
    });
    const unknown = await caller.login.startLogin({
      email: "nobody@example.com",
      startLoginRequest: (await clientStartLogin(password, "nobody@example.com")).startLoginRequest,
    });

    expect(unknown.attemptId).toMatch(UUIDV4_RE);
    expect(unknown.loginResponse.length).toBe(known.loginResponse.length);
  });

  it("unknown email fails client-side exactly like a wrong password", async () => {
    await expect(login("nobody@example.com", password)).resolves.toBeNull();
  });

  it("finishLogin on a fake attempt → UNAUTHORIZED", async () => {
    const caller = createCaller(buildTestContext(undefined));
    const { attemptId } = await caller.login.startLogin({
      email: "nobody@example.com",
      startLoginRequest: (await clientStartLogin(password, "nobody@example.com")).startLoginRequest,
    });
    // Replay a real user's KE3 against the fake attempt.
    await register("alice@example.com", password);
    const started = await clientStartLogin(password, "alice@example.com");
    const { loginResponse } = await caller.login.startLogin({
      email: "alice@example.com",
      startLoginRequest: started.startLoginRequest,
    });
    const result = await started.finish(loginResponse);
    if (!result) throw new Error("OPAQUE authFinish failed");
    const failureLabels = { flow: "login", stage: "finishLogin", reason: "user_not_found" };
    const failuresBefore = await counterValue("lutrel_auth_failures_total", failureLabels);
    await expect(
      caller.login.finishLogin({
        email: "nobody@example.com",
        attemptId,
        finishLoginRequest: result.finishLoginRequest,
        authSalt: AUTH_SALT,
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(await counterValue("lutrel_auth_failures_total", failureLabels)).toBe(
      failuresBefore + 1,
    );
  });
});

describe("loginRouter — login attempts", () => {
  const email = "alice@example.com";
  const password = "correct horse battery staple";

  it("a third party's startLogin does not break the victim's in-flight login", async () => {
    await register(email, password);
    const caller = createCaller(buildTestContext(undefined));

    const victim = await clientStartLogin(password, email);
    const { loginResponse, attemptId } = await caller.login.startLogin({
      email,
      startLoginRequest: victim.startLoginRequest,
    });

    // Attacker spams startLogin for the same email in between.
    await caller.login.startLogin({
      email,
      startLoginRequest: (await clientStartLogin("guess", email)).startLoginRequest,
    });

    const result = await victim.finish(loginResponse);
    if (!result) throw new Error("OPAQUE authFinish failed");
    const finished = await caller.login.finishLogin({
      email,
      attemptId,
      finishLoginRequest: result.finishLoginRequest,
      authSalt: AUTH_SALT,
    });
    expect("sessionId" in finished && finished.sessionId).toMatch(UUIDV4_RE);
  });

  it("an attempt id can only be finished once", async () => {
    await register(email, password);
    const caller = createCaller(buildTestContext(undefined));
    const started = await clientStartLogin(password, email);
    const { loginResponse, attemptId } = await caller.login.startLogin({
      email,
      startLoginRequest: started.startLoginRequest,
    });
    const result = await started.finish(loginResponse);
    if (!result) throw new Error("OPAQUE authFinish failed");
    const input = {
      email,
      attemptId,
      finishLoginRequest: result.finishLoginRequest,
      authSalt: AUTH_SALT,
    };

    await caller.login.finishLogin(input);
    await expect(caller.login.finishLogin(input)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("an attempt id is bound to its email", async () => {
    await register(email, password);
    await register("bob@example.com", password);
    const caller = createCaller(buildTestContext(undefined));
    const started = await clientStartLogin(password, email);
    const { loginResponse, attemptId } = await caller.login.startLogin({
      email,
      startLoginRequest: started.startLoginRequest,
    });
    const result = await started.finish(loginResponse);
    if (!result) throw new Error("OPAQUE authFinish failed");
    await expect(
      caller.login.finishLogin({
        email: "bob@example.com",
        attemptId,
        finishLoginRequest: result.finishLoginRequest,
        authSalt: AUTH_SALT,
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});

describe("loginRouter — per-account throttling", () => {
  const email = "alice@example.com";
  const password = "correct horse battery staple";

  async function startLogins(target: string, n: number) {
    const caller = createCaller(buildTestContext(undefined));
    const { startLoginRequest } = await clientStartLogin(password, target);
    for (let i = 0; i < n; i++) {
      await caller.login.startLogin({ email: target, startLoginRequest });
    }
  }

  it.each([
    ["known", email],
    ["unknown", "nobody@example.com"],
  ])("locks a %s email after the free attempts are used up", async (_label, target) => {
    await register(email, password);
    await startLogins(target, LOGIN_FREE_ATTEMPTS);
    const throttledBefore = await counterValue("lutrel_rate_limited_total", { limiter: "login" });
    // Sent together: the first lock lasts only 1 s, which a loaded machine can outlast between two
    // sequential starts.
    const caller = createCaller(buildTestContext(undefined));
    const { startLoginRequest } = await clientStartLogin(password, target);
    const results = await Promise.allSettled([
      caller.login.startLogin({ email: target, startLoginRequest }),
      caller.login.startLogin({ email: target, startLoginRequest }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected");
    expect(refused?.reason).toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(await counterValue("lutrel_rate_limited_total", { limiter: "login" })).toBe(
      throttledBefore + 1,
    );
  });

  it("parallel starts can't slip past the lock", async () => {
    const caller = createCaller(buildTestContext(undefined));
    const { startLoginRequest } = await clientStartLogin(password, email);
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, () => caller.login.startLogin({ email, startLoginRequest })),
    );
    const answered = results.filter((r) => r.status === "fulfilled");
    expect(answered).toHaveLength(LOGIN_FREE_ATTEMPTS + 1);
    for (const r of results) {
      if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "TOO_MANY_REQUESTS" });
    }
  });

  it("does not affect other accounts", async () => {
    await register(email, password);
    await startLogins("mallory@example.com", LOGIN_FREE_ATTEMPTS + 1);
    await expect(login(email, password)).resolves.toMatchObject({
      sessionId: expect.stringMatching(UUIDV4_RE),
    });
  });

  it("a successful login resets the counter", async () => {
    await register(email, password);
    await startLogins(email, LOGIN_FREE_ATTEMPTS - 1);
    await login(email, password);
    await startLogins(email, LOGIN_FREE_ATTEMPTS);
    await expect(login(email, password)).resolves.toMatchObject({
      sessionId: expect.stringMatching(UUIDV4_RE),
    });
  });
});

describe("loginRouter — logout", () => {
  const SESSION_ID = "11111111-1111-1111-1111-111111111111";
  const SESSION_KEY = "deterministic-session-key";

  async function seedSession(): Promise<{ authKey: Uint8Array }> {
    const authSalt = genKey();
    const authKey = await deriveAuthKey(SESSION_KEY, authSalt);
    await redis.set(
      `session:${SESSION_ID}`,
      JSON.stringify({
        userId: "user-A",
        rawAuthKey: toBase64(authKey),
        authenticatedAt: Date.now(),
      }),
      "EX",
      3600,
    );
    return { authKey };
  }

  it("deletes the Redis session and returns ok", async () => {
    const { authKey } = await seedSession();
    const headers = await signRequest({
      authKey,
      sessionId: SESSION_ID,
      type: "mutation",
      path: "login.logout",
      input: undefined,
    });
    const caller = createCaller(buildTestContext(headers));
    await expect(caller.login.logout()).resolves.toEqual({ ok: true });
    expect(await redis.exists(`session:${SESSION_ID}`)).toBe(0);
  });

  it("logout without auth headers → UNAUTHORIZED", async () => {
    await seedSession();
    const caller = createCaller(buildTestContext(undefined));
    await expect(caller.login.logout()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(await redis.exists(`session:${SESSION_ID}`)).toBe(1);
  });
});
