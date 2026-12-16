import { type ErrorReportPayload, errorReportSchema } from "@repo/schema";
import type { PreferencesStore } from "../preferences/PreferencesStore";
import { PREF_KEYS } from "../preferences/preference-keys";
import { buildErrorReportPayload, type ErrorReportEnvironment } from "./error-report-payload";

export type { ErrorReportEnvironment } from "./error-report-payload";

type Sender = (report: ErrorReportPayload) => Promise<unknown>;
/** `send` is true only for a report captured while the user had opted in. */
type Entry = { send: boolean; report: ErrorReportPayload };

const MAX_KEPT = 10;
/** A crash loop must not turn into a request storm. */
const MAX_SENT_PER_RUN = 5;

let store: PreferencesStore | null = null;
let sender: Sender | null = null;
let sent = 0;
let flushing = false;
const captured = new WeakSet<object>();
const listeners = new Set<() => void>();
let snapshot: { raw: string | null; reports: ErrorReportPayload[] } = { raw: null, reports: [] };

function readEntries(): Entry[] {
  try {
    const parsed: unknown = JSON.parse(store?.get(PREF_KEYS.unsentErrorReports) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry: Partial<Entry> | null) => {
      const report = errorReportSchema.safeParse(entry?.report);
      return report.success ? [{ send: entry?.send === true, report: report.data }] : [];
    });
  } catch {
    return [];
  }
}

function writeEntries(entries: Entry[]) {
  store?.set(PREF_KEYS.unsentErrorReports, JSON.stringify(entries));
  for (const listener of listeners) listener();
}

const isEnabled = () => store?.get(PREF_KEYS.errorReports) === "true";

async function flush() {
  if (flushing) return;
  flushing = true;
  try {
    while (sender && isEnabled() && sent < MAX_SENT_PER_RUN) {
      const next = readEntries().find((entry) => entry.send);
      if (!next) break;
      sent++;
      await sender(next.report);
      writeEntries(readEntries().filter((entry) => entry.report.errorId !== next.report.errorId));
    }
  } catch {
    // Not taken (offline, rate limit): it stays in the list for the next run.
  } finally {
    flushing = false;
  }
}

export function setErrorReportStore(next: PreferencesStore) {
  store = next;
  for (const listener of listeners) listener();
}

export function setErrorReportSender(next: Sender | null) {
  sender = next;
  void flush();
}

export function setErrorReportsEnabled(enabled: boolean) {
  store?.set(PREF_KEYS.errorReports, JSON.stringify(enabled));
  // Opting out withdraws what is waiting: opting in again must not send it.
  if (!enabled) writeEntries(readEntries().map((entry) => ({ ...entry, send: false })));
}

export function captureErrorReport(err: unknown, env: ErrorReportEnvironment) {
  if (!store) return;
  if (typeof err === "object" && err !== null) {
    if (captured.has(err)) return;
    captured.add(err);
  }
  const report = buildErrorReportPayload(err, env);
  const signature = ({ name, frames }: ErrorReportPayload) => JSON.stringify([name, frames]);
  const entries = readEntries();
  const send = isEnabled();
  const same =
    report.frames.length > 0
      ? entries.find((entry) => signature(entry.report) === signature(report))
      : undefined;
  // A copy that will never be sent (from before the opt-in) must not hide one that would be.
  if (same && (same.send || !send)) return;
  writeEntries([...entries.filter((entry) => entry !== same), { send, report }].slice(-MAX_KEPT));
  void flush();
}

/** The same array until the stored list changes (`useSyncExternalStore`). */
export function getUnsentErrorReports(): ErrorReportPayload[] {
  const raw = store?.get(PREF_KEYS.unsentErrorReports) ?? null;
  if (raw !== snapshot.raw) snapshot = { raw, reports: readEntries().map((entry) => entry.report) };
  return snapshot.reports;
}

export function clearUnsentErrorReports() {
  writeEntries([]);
}

export function subscribeToErrorReports(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
