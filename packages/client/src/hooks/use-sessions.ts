import type { SessionInfo } from "@repo/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext } from "react";
import { SessionContext } from "../providers/SessionProvider";
import { localQueryOptions } from "../util/local-query-options";
import { useTRPCClient } from "../util/trpc";
import { ACCOUNT_ACTIVITY_KEY } from "./use-account-activity";

const SESSIONS_KEY = "account-sessions";
/** Another device signing in or out shows up without a reload. */
const SESSIONS_REFRESH_MS = 30_000;

/**
 * The account's signed-in devices (server sessions), this one first. Only
 * `online`: the list lives on the server. Ending another device's session
 * locks it like a sign-out (`SESSION_SIGNED_OUT`); its local vault stays.
 */
export function useSessions() {
  const { mode } = useContext(SessionContext);
  const trpc = useTRPCClient();
  const queryClient = useQueryClient();
  const online = mode === "online";

  const { data, isPending, error } = useQuery({
    queryKey: [SESSIONS_KEY],
    enabled: online,
    // Always stale: opening the page again or coming back to the app refetches it.
    staleTime: 0,
    refetchInterval: SESSIONS_REFRESH_MS,
    queryFn: async (): Promise<SessionInfo[]> => {
      const sessions = await trpc.session.list.query();
      return [...sessions].sort((a, b) => Number(b.current) - Number(a.current));
    },
  });

  const mutation = useMutation({
    ...localQueryOptions,
    mutationFn: async (run: () => Promise<unknown>) => await run(),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: [SESSIONS_KEY] }),
        queryClient.invalidateQueries({ queryKey: [ACCOUNT_ACTIVITY_KEY] }),
      ]),
  });

  return {
    sessions: online ? (data ?? []) : [],
    isPending: online && isPending,
    error,
    /** End another device's session by its `id`. */
    revoke: (id: string) => mutation.mutateAsync(() => trpc.session.revoke.mutate({ id })),
    /** End every session but this device's ("log out other devices"). */
    revokeOthers: () => mutation.mutateAsync(() => trpc.session.revokeOthers.mutate({})),
    pending: mutation.isPending,
  };
}
