/**
 * For a server list that changes without this device (devices, account activity): always stale, so
 * opening the page or regaining focus refetches, plus a poll while it is open.
 */
export const liveQueryOptions = { staleTime: 0, refetchInterval: 30_000 } as const;
