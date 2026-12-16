import { DEVICE_NAME_HEADER } from "@repo/crypto";
import { generateAuthHeaders } from "./headers";

type Operation = Parameters<typeof generateAuthHeaders>[0];

/** The calls that start a session: the server stores the name with it. */
const NAMED_PATHS = new Set(["login.finishLogin", "login.finishDeviceLogin"]);

export async function requestHeaders(op: Operation, deviceName?: string | Promise<string>) {
  // Crash counts and error reports must not be tied to an account (ADR 0003).
  if (op.path.startsWith("clientError.")) return {};
  const headers = await generateAuthHeaders(op);
  const name = NAMED_PATHS.has(op.path) ? await deviceName : undefined;
  // Header values are Latin-1 only; device names may not be.
  if (name) headers[DEVICE_NAME_HEADER] = encodeURIComponent(name);
  return headers;
}
