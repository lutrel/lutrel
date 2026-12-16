import fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { registerCors } from "./cors";

const ALLOWED = "http://localhost:5173";

async function app() {
  const server = fastify();
  await registerCors(server, new Set([ALLOWED]));
  server.all("/trpc/*", async (_request, reply) => reply.code(415).send());
  return server;
}

function preflight(server: Awaited<ReturnType<typeof app>>, origin: string) {
  return server.inject({
    method: "OPTIONS",
    url: "/trpc/appConfig.getConfig",
    headers: { origin, "access-control-request-method": "POST" },
  });
}

describe("registerCors", () => {
  let server: Awaited<ReturnType<typeof app>> | undefined;
  afterEach(() => server?.close());

  it("answers a preflight from an allowed origin", async () => {
    server = await app();
    const res = await preflight(server, ALLOWED);
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe(ALLOWED);
  });

  it("refuses a preflight from any other origin with 403, before the routes", async () => {
    server = await app();
    const res = await preflight(server, "http://127.0.0.1:1430");
    expect(res.statusCode).toBe(403);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("sends no CORS headers to a request from another origin", async () => {
    server = await app();
    const res = await server.inject({
      method: "POST",
      url: "/trpc/x",
      headers: { origin: "https://evil.example" },
    });
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("lets a request without an Origin header through", async () => {
    server = await app();
    const res = await server.inject({ method: "POST", url: "/trpc/x" });
    expect(res.statusCode).toBe(415);
  });
});
