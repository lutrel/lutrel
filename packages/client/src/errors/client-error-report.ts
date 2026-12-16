import { CLIENT_ERROR_PLATFORMS, type ClientErrorInput, clientErrorVersion } from "@repo/schema";
import { useContext, useEffect } from "react";
import { usePreferences } from "../providers/PreferencesProvider";
import { SessionContext } from "../providers/SessionProvider";
import { useTRPCClient } from "../util/trpc";
import { setErrorReportSender, setErrorReportStore } from "./error-report-queue";

export type { ClientErrorInput } from "@repo/schema";

type Sender = (report: ClientErrorInput) => Promise<unknown>;

export type ClientErrorEnvironment = {
  platform: (typeof CLIENT_ERROR_PLATFORMS)[number];
  appVersion: string;
};

type ClientErrorOccurrence = Pick<ClientErrorInput, "kind" | "area">;

/** A crash loop must not turn into a request storm. */
const MAX_REPORTS_PER_RUN = 5;

let sender: Sender | null = null;
let sent = 0;

export function setClientErrorSender(next: Sender | null) {
  sender = next;
}

const reported = new WeakSet<object>();

/**
 * Counts a crash on the server (kind, area, platform, release: no message, no stack, no ID).
 * Does nothing unless an account session is attached, so a local vault never talks to the server.
 */
export function reportClientError(
  err: unknown,
  { kind, area }: ClientErrorOccurrence,
  { platform, appVersion }: ClientErrorEnvironment,
) {
  if (!sender || sent >= MAX_REPORTS_PER_RUN) return;
  if (typeof err === "object" && err !== null) {
    if (reported.has(err)) return;
    reported.add(err);
  }
  sent++;
  sender({ kind, area, platform, version: clientErrorVersion(appVersion) }).catch(() => {});
}

/** Mount once inside the providers: crash counts and error reports are sent only while an account session is attached. */
export function useClientErrorReporting() {
  const trpcClient = useTRPCClient();
  const { mode } = useContext(SessionContext);
  const attached = mode === "online";
  const store = usePreferences();

  useEffect(() => setErrorReportStore(store), [store]);

  useEffect(() => {
    if (!attached) return;
    setClientErrorSender((report) => trpcClient.clientError.report.mutate(report));
    setErrorReportSender((report) => trpcClient.clientError.send.mutate(report));
    return () => {
      setClientErrorSender(null);
      setErrorReportSender(null);
    };
  }, [attached, trpcClient]);
}
