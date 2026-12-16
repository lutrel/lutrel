import z from "zod";
import {
  CLIENT_ERROR_OTHER_VERSION,
  CLIENT_ERROR_PLATFORMS,
  RELEASE_VERSION,
} from "./client-error-schema";

/** The literal path segments of the apps' routes; any other segment is an ID or free text. */
const ROUTE_SEGMENTS: ReadonlySet<string> = new Set(
  (
    "account appearance backup breached create demo devices duplicates edit enroll-biometric general " +
    "generate-password generator index insecure invite login member members new old pass-monitor record " +
    "recover restore reused search security settings share shortcuts sync tag tags trash two-factor " +
    "vault vaults versions weak welcome"
  ).split(" "),
);
const ROUTE_ID = ":id";

/** `/record/8f3a/edit?generate` → `/record/:id/edit`: no IDs, no query string. */
export function routePattern(path: string): string {
  const [pathname = ""] = path.split(/[?#]/);
  const segments = pathname
    .split("/")
    .filter(Boolean)
    .slice(0, 8)
    .map((segment) => (ROUTE_SEGMENTS.has(segment) ? segment : ROUTE_ID));
  return `/${segments.join("/")}`;
}

export const ERROR_REPORT_MAX_FRAMES = 30;
export const ERROR_NAME_PATTERN = /^(?:[A-Za-z]{0,40}(?:Error|Exception)|NonError)$/;
export const ERROR_CODE_PATTERN = /^[A-Z0-9_]{1,40}$/;
export const FRAME_FUNCTION_PATTERN = /^[A-Za-z0-9_$.<>[\] ]{1,80}$/;
export const FRAME_FILE_PATTERN = /^[A-Za-z0-9_.-]{1,80}\.(?:[cm]?[jt]sx?|bundle|jsbundle|hbc)$/;
export const FRAME_NO_FILE = "<anonymous>";
const STACK_FRAME =
  /^at (?:[A-Za-z0-9_$.<>[\] ]{1,80} \((?:[A-Za-z0-9_.-]{1,90}|<anonymous>):\d{1,7}:\d{1,7}\)|(?:[A-Za-z0-9_.-]{1,90}|<anonymous>):\d{1,7}:\d{1,7})$/;
const OS = /^(?:macos|windows|linux|chromeos|ios|android|other)(?: \d{1,3}(?:\.\d{1,3}){0,2})?$/;

/**
 * Everything an error report may hold (ADR 0003): no message, no input data, no identifier of a
 * user or record. The server refuses any other field.
 */
export const errorReportSchema = z
  .object({
    errorId: z.string().regex(/^[0-9a-f]{8}$/),
    name: z.string().regex(ERROR_NAME_PATTERN),
    code: z.string().regex(ERROR_CODE_PATTERN).optional(),
    frames: z.array(z.string().regex(STACK_FRAME)).max(ERROR_REPORT_MAX_FRAMES),
    version: z.union([z.literal(CLIENT_ERROR_OTHER_VERSION), z.string().regex(RELEASE_VERSION)]),
    platform: z.enum(CLIENT_ERROR_PLATFORMS),
    os: z.string().regex(OS),
    route: z
      .string()
      .max(200)
      .refine((route) => routePattern(route.replaceAll(ROUTE_ID, "x")) === route),
  })
  .strict();

export type ErrorReportPayload = z.infer<typeof errorReportSchema>;
