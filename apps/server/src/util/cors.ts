import cors from "@fastify/cors";
import type { FastifyInstance } from "fastify";

/**
 * CORS for the exact origins in `origins`; a request without an Origin header (same-origin, proxy, non-browser) passes.
 * A refused origin gets no CORS headers, so the browser blocks the response.
 */
export async function registerCors(app: FastifyInstance, origins: ReadonlySet<string>) {
  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin || origins.has(origin)) {
        cb(null, true);
        return;
      }
      app.log.warn({ origin }, "cors.rejected");
      cb(null, false);
    },
  });
  // @fastify/cors leaves a refused preflight to the routes, where tRPC logs a misleading 415.
  app.addHook("onRequest", async (request, reply) => {
    const { origin } = request.headers;
    if (request.method === "OPTIONS" && origin && !origins.has(origin)) {
      return reply.code(403).send();
    }
  });
}
