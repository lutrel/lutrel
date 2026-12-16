import {
  CLIENT_ERROR_PLATFORMS,
  clientErrorVersion,
  ERROR_CODE_PATTERN,
  ERROR_NAME_PATTERN,
  ERROR_REPORT_MAX_FRAMES,
  type ErrorReportPayload,
  FRAME_FILE_PATTERN,
  FRAME_FUNCTION_PATTERN,
  FRAME_NO_FILE,
  routePattern,
} from "@repo/schema";
import { errorCode, errorIdFor, errorName } from "./error-report";

export type ErrorReportEnvironment = {
  platform: (typeof CLIENT_ERROR_PLATFORMS)[number];
  appVersion: string;
  /** OS family, optionally with a version: "macos", "ios 18.2". */
  os: string;
  /** The path in view; reduced to its pattern here. */
  route: string;
};

const V8_FRAME = /^\s*at (?:(.*?) \((.*)\)|(.*?))\s*$/;
const GECKO_FRAME = /^([^@]*)@(.*?)\s*$/;
const LOCATION = /^(.*):(\d{1,7}):(\d{1,7})$/;

/** Rebuilt from its parts, so a URL's path, query or fragment never leaves the device. */
function reportFrame(line: string): string | null {
  const v8 = V8_FRAME.exec(line);
  const gecko = v8 ? null : GECKO_FRAME.exec(line);
  const fn = v8 ? v8[1] : gecko?.[1];
  const location = LOCATION.exec((v8 ? (v8[2] ?? v8[3]) : gecko?.[2]) ?? "");
  if (!location) return null;
  const [, url = "", row, column] = location;
  const base = url.split(/[?#]/)[0]?.split("/").pop() ?? "";
  const position = `${FRAME_FILE_PATTERN.test(base) ? base : FRAME_NO_FILE}:${row}:${column}`;
  return fn && FRAME_FUNCTION_PATTERN.test(fn) ? `at ${fn} (${position})` : `at ${position}`;
}

/**
 * The stack without the message V8 repeats above the frames: a message can hold lines shaped like one.
 * Empty when that header can't be told apart (the message was changed after the stack was taken).
 */
function frameLines({ stack = "", message, name }: Error): string[] {
  const at = message ? stack.indexOf(message) : -1;
  if (at !== -1) return stack.slice(at + message.length).split("\n");
  const lines = stack.split("\n");
  const [first = ""] = lines;
  if (first === name) return lines.slice(1);
  // Firefox and Safari put no header above the frames.
  const headerless = !/^\s+at /m.test(stack) && !first.startsWith(`${name}:`);
  return headerless ? lines : [];
}

function reportFrames(err: unknown): string[] {
  if (!(err instanceof Error)) return [];
  return frameLines(err)
    .map(reportFrame)
    .filter((frame) => frame !== null)
    .slice(0, ERROR_REPORT_MAX_FRAMES);
}

/** Built field by field from the allowlist (ADR 0003): nothing else of the error is read. */
export function buildErrorReportPayload(
  err: unknown,
  { platform, appVersion, os, route }: ErrorReportEnvironment,
): ErrorReportPayload {
  const name = errorName(err);
  const code = errorCode(err);
  return {
    errorId: errorIdFor(err),
    name: ERROR_NAME_PATTERN.test(name) ? name : "Error",
    ...(code && ERROR_CODE_PATTERN.test(code) ? { code } : {}),
    frames: reportFrames(err),
    version: clientErrorVersion(appVersion),
    platform,
    os,
    route: routePattern(route),
  };
}
