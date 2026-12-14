import rateLimit from "@fastify/rate-limit";
import fastify from "fastify";
import { describe, expect, it } from "vitest";
import { RATE_LIMITS, rateLimitBucket, rateLimitOptions } from "./rate-limit";

async function buildApp() {
  const app = fastify();
  await app.register(rateLimit, rateLimitOptions);
  app.post("/trpc/:path", async () => ({ ok: true }));
  return app;
}

async function post(app: Awaited<ReturnType<typeof buildApp>>, path: string, times: number) {
  const codes: number[] = [];
  for (let i = 0; i < times; i++) {
    const res = await app.inject({ method: "POST", url: `/trpc/${path}` });
    codes.push(res.statusCode);
  }
  return codes;
}

describe("rateLimitBucket", () => {
  it("puts device logins in their own bucket, other auth calls in the auth one", () => {
    expect(rateLimitBucket("/trpc/login.startDeviceLogin")).toBe("deviceLogin");
    expect(rateLimitBucket("/trpc/login.finishDeviceLogin?x=1")).toBe("deviceLogin");
    expect(rateLimitBucket("/trpc/login.startDeviceLoginX")).toBe("auth");
    expect(rateLimitBucket("/trpc/login.startLogin")).toBe("auth");
    expect(rateLimitBucket("/trpc/register.startRegistration")).toBe("auth");
    expect(rateLimitBucket("/trpc/recovery.finishRecovery")).toBe("auth");
    expect(rateLimitBucket("/trpc/record.sync")).toBe("general");
  });
});

describe("per-IP rate limit", () => {
  it(`keeps password logins at ${RATE_LIMITS.auth} a minute`, async () => {
    const app = await buildApp();
    const codes = await post(app, "login.startLogin", RATE_LIMITS.auth + 1);
    expect(codes.slice(0, RATE_LIMITS.auth).every((c) => c === 200)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });

  it("counts device logins apart from password logins and other calls", async () => {
    const app = await buildApp();
    expect(await post(app, "login.startLogin", RATE_LIMITS.auth + 1)).toContain(429);
    await post(app, "record.sync", 20);

    const device = await post(app, "login.startDeviceLogin", RATE_LIMITS.deviceLogin / 2);
    const finish = await post(app, "login.finishDeviceLogin", RATE_LIMITS.deviceLogin / 2);
    expect([...device, ...finish].every((c) => c === 200)).toBe(true);
    expect(await post(app, "login.startDeviceLogin", 1)).toEqual([429]);
    expect(await post(app, "record.sync", 1)).toEqual([200]);
  });
});
