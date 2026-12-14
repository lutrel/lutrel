import { Gauge, type Registry } from "@prometheus-io/client";
import type { FastifyInstance } from "fastify";
import { hasDatabaseError } from "./util/loggable-error";

export type HealthCheck = () => Promise<unknown>;

export const HEALTH_CHECK_TIMEOUT_MS = 2_000;

type CheckResult = { status: "ok" } | { status: "error"; error: string };

function withTimeout(check: HealthCheck, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([check(), timeout]).finally(() => clearTimeout(timer));
}

export async function runHealthChecks(
  checks: Record<string, HealthCheck>,
  timeoutMs = HEALTH_CHECK_TIMEOUT_MS,
): Promise<{ ok: boolean; checks: Record<string, CheckResult> }> {
  const entries = await Promise.all(
    Object.entries(checks).map(async ([name, check]): Promise<[string, CheckResult]> => {
      try {
        await withTimeout(check, timeoutMs);
        return [name, { status: "ok" }];
      } catch (err) {
        const error = hasDatabaseError(err)
          ? "database error"
          : err instanceof Error
            ? err.message
            : String(err);
        return [name, { status: "error", error }];
      }
    }),
  );
  return {
    ok: entries.every(([, result]) => result.status === "ok"),
    checks: Object.fromEntries(entries),
  };
}

export const PUBLIC_HEALTH_CACHE_MS = 5_000;

/**
 * The status page's probe on the public listener: one database check, answered `ok` or `not ok` and nothing else.
 * The result is shared for a few seconds so a flood of requests costs one query, not one each.
 */
export function registerPublicHealthRoute(
  app: FastifyInstance,
  {
    path,
    check,
    cacheMs = PUBLIC_HEALTH_CACHE_MS,
    timeoutMs = HEALTH_CHECK_TIMEOUT_MS,
  }: { path: string; check: HealthCheck; cacheMs?: number; timeoutMs?: number },
) {
  let cached: { at: number; result: Promise<boolean> } | undefined;

  const probe = async (log: FastifyInstance["log"]) => {
    try {
      await withTimeout(check, timeoutMs);
      return true;
    } catch (err) {
      log.warn({ err }, "health.public_failed");
      return false;
    }
  };

  app.get(path, { config: { rateLimit: false }, logLevel: "warn" }, async (req, reply) => {
    const now = Date.now();
    if (!cached || now - cached.at >= cacheMs) cached = { at: now, result: probe(req.log) };
    const ok = await cached.result;
    return reply
      .code(ok ? 200 : 503)
      .header("cache-control", "no-store")
      .type("text/plain")
      .send(ok ? "ok" : "not ok");
  });
}

export function registerHealthRoutes(
  app: FastifyInstance,
  { checks, registry }: { checks: Record<string, HealthCheck>; registry: Registry },
) {
  new Gauge({
    name: "lutrel_dependency_up",
    help: "1 when the dependency answered its health check at scrape time",
    labelNames: ["dependency"] as const,
    registers: [registry],
    async collect() {
      const health = await runHealthChecks(checks);
      for (const [dependency, result] of Object.entries(health.checks)) {
        this.set({ dependency }, result.status === "ok" ? 1 : 0);
      }
    },
  });

  const routeConfig = { logLevel: "warn" } as const;

  app.get("/health", routeConfig, async (req, reply) => {
    const health = await runHealthChecks(checks);
    if (!health.ok) req.log.warn({ checks: health.checks }, "health.failed");
    const statuses = Object.fromEntries(
      Object.entries(health.checks).map(([name, result]) => [name, result.status]),
    );
    return reply
      .code(health.ok ? 200 : 503)
      .header("cache-control", "no-store")
      .send({ status: health.ok ? "ok" : "error", checks: statuses });
  });

  app.get("/metrics", routeConfig, async (_req, reply) => {
    return reply
      .header("content-type", registry.contentType)
      .header("cache-control", "no-store")
      .send(await registry.metrics());
  });
}
