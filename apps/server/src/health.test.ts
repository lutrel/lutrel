import { Registry } from "@prometheus-io/client";
import { db } from "@repo/db";
import { sql } from "drizzle-orm";
import fastify from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import {
  type HealthCheck,
  registerHealthRoutes,
  registerPublicHealthRoute,
  runHealthChecks,
} from "./health";
import { metricsRegistry, recordTrpcCall } from "./metrics";
import { redis } from "./redis";

function buildApp(checks: Record<string, HealthCheck>, registry = new Registry()) {
  const app = fastify();
  registerHealthRoutes(app, { checks, registry });
  return app;
}

afterAll(() => {
  redis.disconnect();
});

describe("runHealthChecks", () => {
  it("fails a check that doesn't answer in time", async () => {
    const health = await runHealthChecks({ slow: () => new Promise(() => {}) }, 10);
    expect(health).toEqual({
      ok: false,
      checks: { slow: { status: "error", error: "timed out after 10 ms" } },
    });
  });
});

describe("GET /health", () => {
  it("answers 200 when Postgres and Redis respond", async () => {
    const app = buildApp({
      db: () => db.execute(sql`select 1`),
      redis: () => redis.ping(),
    });
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({ status: "ok", checks: { db: "ok", redis: "ok" } });
  });

  it("answers 503 naming the failed dependency, without its error", async () => {
    const app = buildApp({
      db: async () => {},
      redis: () => Promise.reject(new Error("ECONNREFUSED 10.0.0.5:6379")),
    });
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: "error", checks: { db: "ok", redis: "error" } });
    expect(res.body).not.toContain("ECONNREFUSED");
  });
});

describe("GET <prefix>/health (public)", () => {
  function buildPublic(check: HealthCheck, cacheMs?: number) {
    const app = fastify();
    registerPublicHealthRoute(app, { path: "/trpc/health", check, cacheMs });
    return app;
  }

  it("answers 200 ok with no details", async () => {
    const res = await buildPublic(async () => {}).inject({ method: "GET", url: "/trpc/health" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("ok");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("answers 503 not ok without the error", async () => {
    const app = buildPublic(() => Promise.reject(new Error("ECONNREFUSED 10.0.0.5:5432")));
    const res = await app.inject({ method: "GET", url: "/trpc/health?x=1" });
    expect(res.statusCode).toBe(503);
    expect(res.body).toBe("not ok");
  });

  it("shares one check between requests within the cache window", async () => {
    let calls = 0;
    const app = buildPublic(async () => {
      calls++;
    }, 60_000);
    await Promise.all([1, 2, 3].map(() => app.inject({ method: "GET", url: "/trpc/health" })));
    expect(calls).toBe(1);
  });
});

describe("GET /metrics", () => {
  it("exposes dependency status and tRPC call metrics in Prometheus format", async () => {
    recordTrpcCall("login.startLogin", "mutation", "OK", 42);
    const app = buildApp(
      { db: async () => {}, redis: () => Promise.reject(new Error("down")) },
      metricsRegistry,
    );
    const res = await app.inject({ method: "GET", url: "/metrics" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.body).toContain('lutrel_dependency_up{dependency="db"} 1');
    expect(res.body).toContain('lutrel_dependency_up{dependency="redis"} 0');
    expect(res.body).toContain(
      'lutrel_trpc_requests_total{path="login.startLogin",type="mutation",code="OK"} 1',
    );
    expect(res.body).toContain("lutrel_trpc_request_duration_seconds_bucket");
    expect(res.body).toContain("lutrel_process_resident_memory_bytes");
  });
});
