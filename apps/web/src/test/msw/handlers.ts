import { HttpResponse, http } from "msw";

const TRPC_BASE = "http://localhost/trpc";

function trpcQuery<T>(procedure: string, data: T) {
  return http.get(`${TRPC_BASE}/${procedure}`, () => HttpResponse.json({ result: { data } }));
}

export const handlers = [trpcQuery("appConfig.getConfig", { registrationEnabled: true })];
