import {
  type ClientErrorInput,
  captureErrorReport,
  describeError,
  type ErrorDescription,
  reportClientError,
} from "@repo/client";
import Constants from "expo-constants";
import { Platform } from "react-native";

const APP_VERSION = Constants.expoConfig?.version ?? "dev";
const ERROR_ENVIRONMENT = {
  appVersion: APP_VERSION,
  platform: `${Platform.OS} ${Platform.Version}`,
};

export function describeNativeError(err: unknown): ErrorDescription {
  return describeError(err, ERROR_ENVIRONMENT);
}

let currentRoute = "/";

/** The root layout keeps it current: a crash handler has no router hooks. */
export function setErrorRoute(path: string) {
  currentRoute = path;
}

/** Counts the crash on the server and, if the user opted in, sends a report (ADR 0003). */
export function reportNativeError(
  err: unknown,
  kind: ClientErrorInput["kind"],
  area: ClientErrorInput["area"],
) {
  const platform = Platform.OS === "android" ? "android" : "ios";
  reportClientError(err, { kind, area }, { platform, appVersion: APP_VERSION });
  captureErrorReport(err, {
    platform,
    appVersion: APP_VERSION,
    os: `${platform} ${Platform.Version}`,
    route: currentRoute,
  });
}
