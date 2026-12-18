import {
  type PasskeyCreateRequest,
  type PasskeyGetRequest,
  passkeyAlgorithm,
} from "../shared/webauthn-bridge";
import type { LoginFrame } from "./frames";

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** A page WebAuthn runs on: https, or http on localhost (a secure context), never an IP address. */
function webAuthnHost(origin: string): string | undefined {
  const { protocol, hostname } = new URL(origin);
  if (IPV4.test(hostname) || hostname.startsWith("[")) return undefined;
  const local = hostname === "localhost" || hostname.endsWith(".localhost");
  return protocol === "https:" || (protocol === "http:" && local) ? hostname : undefined;
}

/**
 * The rpId the frame at `origin` may create a passkey for: the request's own, or the frame's host
 * without one. It must be the host or a domain above it of at least two labels: there is no public
 * suffix list here, so `co.uk` from `a.co.uk` passes where the browser would refuse it (see
 * docs/security/threat-model-inputs.md). Undefined: the browser's own `create` decides.
 */
export function passkeyRpId(request: { rpId?: string }, origin: string): string | undefined {
  const host = webAuthnHost(origin);
  if (!host) return undefined;
  const rpId = (request.rpId ?? host).toLowerCase();
  if (rpId === host) return rpId;
  return rpId.includes(".") && host.endsWith(`.${rpId}`) ? rpId : undefined;
}

/**
 * Whether the provider serves the request: ML-DSA-44 or ES256 among its algorithms (none listed:
 * WebAuthn's default, which has ES256), a discoverable credential asked for (`required` or `preferred`),
 * and no demand for a roaming authenticator (a security key).
 */
export function servesPasskeyRequest(request: PasskeyCreateRequest): boolean {
  const { algorithms, residentKey, requireResidentKey, attachment } = request;
  if (passkeyAlgorithm(algorithms) === undefined) return false;
  const discoverable =
    residentKey === "required" ||
    residentKey === "preferred" ||
    (residentKey !== "discouraged" && requireResidentKey === true);
  return discoverable && attachment !== "cross-platform";
}

/**
 * The rpId the provider creates the frame's passkey for; undefined when the browser's own
 * `create` takes the request: a frame of another origin than the top page (its permissions
 * policy is the browser's to check), an rpId that isn't the frame's, or a request it can't serve.
 */
export function passkeyRequestRpId(
  request: PasskeyCreateRequest,
  frame: LoginFrame,
): string | undefined {
  if (frame.crossOrigin || !servesPasskeyRequest(request)) return undefined;
  return passkeyRpId(request, frame.origin);
}

/**
 * The rpId the provider signs the frame's sign-in for, on the same rules as `create`: undefined
 * for a frame of another origin than the top page or an rpId that isn't the frame's.
 */
export function passkeyGetRpId(request: PasskeyGetRequest, frame: LoginFrame): string | undefined {
  if (frame.crossOrigin) return undefined;
  return passkeyRpId(request, frame.origin);
}
