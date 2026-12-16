import {
  type ClientErrorInput,
  captureErrorReport,
  describeError,
  type ErrorDescription,
  reportClientError,
} from "@repo/client";
import { toast } from "@repo/ui";
import { webClipboard } from "./clipboard";

const APP_VERSION = import.meta.env.VITE_APP_VERSION ?? "dev";
const ERROR_ENVIRONMENT = { appVersion: APP_VERSION, platform: "web" };

export function describeWebError(err: unknown): ErrorDescription {
  return describeError(err, ERROR_ENVIRONMENT);
}

const OS_PATTERNS = [
  [/iPhone|iPad|iPod/, "ios"],
  [/Android/, "android"],
  [/Mac OS X|Macintosh/, "macos"],
  [/Windows/, "windows"],
  [/CrOS/, "chromeos"],
  [/Linux/, "linux"],
] as const;

function webOs(): string {
  return OS_PATTERNS.find(([pattern]) => pattern.test(navigator.userAgent))?.[1] ?? "other";
}

/** Counts the crash on the server and, if the user opted in, sends a report (ADR 0003). */
export function reportWebError(
  err: unknown,
  kind: ClientErrorInput["kind"],
  area: ClientErrorInput["area"],
) {
  reportClientError(err, { kind, area }, { platform: "web", appVersion: APP_VERSION });
  captureErrorReport(err, {
    platform: "web",
    appVersion: APP_VERSION,
    os: webOs(),
    route: window.location.pathname,
  });
}

export async function copyErrorDetails(details: string) {
  try {
    // Not a secret (`describeError` keeps messages and record data out): no auto-clear.
    await webClipboard.write(details);
    toast.success("Error details copied");
  } catch {
    toast.error("Couldn't copy the error details");
  }
}
