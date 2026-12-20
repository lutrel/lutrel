import { requestHeaders } from "../../../../packages/client/src/util/request-headers";

export type HttpRequest = { path: string; headers: string; body: string };

/**
 * A client that talks to a listening server as the apps do: tRPC's unbatched wire format with
 * the apps' own request headers (signed once a session is attached). Records every request.
 */
export function httpTrpcClient<TClient>(baseUrl: string, sent: HttpRequest[]): TClient {
  async function mutate(path: string, input: unknown): Promise<unknown> {
    const headers = await requestHeaders({ id: 1, type: "mutation", path, input });
    const body = JSON.stringify(input ?? null);
    sent.push({ path, headers: JSON.stringify(headers), body });
    const res = await fetch(`${baseUrl}/${path}`, {
      method: "POST",
      headers: { ...(headers as Record<string, string>), "content-type": "application/json" },
      body,
    });
    const reply = (await res.json()) as {
      result?: { data?: unknown };
      error?: { message: string };
    };
    if (reply.error) throw new Error(`${path}: ${reply.error.message}`);
    return reply.result?.data;
  }

  return new Proxy(
    {},
    {
      get: (_, router: string) =>
        new Proxy(
          {},
          {
            get: (_router, procedure: string) => ({
              mutate: (input: unknown) => mutate(`${router}.${procedure}`, input),
            }),
          },
        ),
    },
  ) as TClient;
}
