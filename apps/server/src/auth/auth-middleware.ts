import {
  getMessage,
  SESSION_SIGNED_OUT,
  SUBSCRIPTION_SIGNATURE_PATH,
  verifyHmac,
} from "@repo/crypto";
import { ACCOUNT_DISABLED } from "@repo/schema";
import { decodeCanonicalBase64, fromBase64 } from "@repo/util";
import { TRPCError } from "@trpc/server";
import type { Context } from "../context";
import { loggedProcedure, shortHash } from "../logger";
import { emailVerificationEnabled, requireVerifiedEmail } from "../user/email-verification";
import {
  cacheEmailVerified,
  claimNonce,
  getSession,
  isSignedOut,
  recordActiveUser,
  touchSession,
} from "../util/redis-utils";
import { REQUEST_TIMESTAMP_WINDOW_MS } from "../util/time";

// Key changes need an OPAQUE login this recent; a restored or stolen
// long-lived session can't rewrite key material.
export const FRESH_AUTH_WINDOW_MS = 5 * 60_000;

// Unix ms, digits only: `Number` would turn anything else into NaN, which
// passes every window comparison and never goes stale.
const TIMESTAMP_PATTERN = /^\d{13}$/;

function checkTimestamp(timestamp: string): boolean {
  if (!TIMESTAMP_PATTERN.test(timestamp)) return false;
  return Math.abs(Date.now() - Number(timestamp)) <= REQUEST_TIMESTAMP_WINDOW_MS;
}

type AuthFailReason =
  | "session_not_found"
  | "session_signed_out"
  | "missing_auth_headers"
  | "stale_timestamp"
  | "invalid_signature"
  | "replay_detected"
  | "stale_auth"
  | "account_disabled";

type AuthLog = { warn: (obj: object, msg: string) => void } | undefined;

async function denyAuth(
  log: AuthLog,
  path: string,
  reason: AuthFailReason,
  sessionId?: string,
  code: "UNAUTHORIZED" | "FORBIDDEN" = "UNAUTHORIZED",
  message?: string,
): Promise<never> {
  const sidHash = sessionId ? await shortHash(sessionId) : undefined;
  log?.warn({ reason, path, sidHash }, "auth.unauthorized");
  throw new TRPCError({ code, message });
}

type SignedHeaders = { sessionId: string; timestamp: string; signature: string; nonce: string };

/** All four signing headers, or undefined when one is missing or empty. */
function signedHeaders(session: Context["session"]): SignedHeaders | undefined {
  const { sessionId, timestamp, signature, nonce } = session ?? {};
  if (!sessionId || !timestamp || !signature || !nonce) return undefined;
  return { sessionId, timestamp, signature, nonce };
}

async function denyMissingSession(log: AuthLog, path: string, sessionId: string): Promise<never> {
  // Signed out from elsewhere: say so, the client locks instead of going offline.
  if (await isSignedOut(sessionId)) {
    return denyAuth(log, path, "session_signed_out", sessionId, "UNAUTHORIZED", SESSION_SIGNED_OUT);
  }
  return denyAuth(log, path, "session_not_found", sessionId);
}

async function signatureValid(rawAuthKey: string, signature: string, message: string) {
  // A non-canonical spelling of a valid signature would be an altered header that still verifies.
  const signatureBytes = decodeCanonicalBase64(signature);
  if (!signatureBytes) return false;
  return await verifyHmac(fromBase64(rawAuthKey), signatureBytes, message);
}

/**
 * Verify session id + timestamp + one-time nonce + HMAC over
 * `(type, signedPath, timestamp, nonce, input)`. Throws UNAUTHORIZED on any
 * failure; returns the session on success.
 */
async function verifySignedRequest(opts: {
  ctx: Context;
  path: string;
  type: string;
  signedPath: string;
  input: unknown;
}) {
  const { ctx, path, type, signedPath, input } = opts;
  const log = ctx.req?.log;

  const headers = signedHeaders(ctx.session);
  if (!headers) return denyAuth(log, path, "missing_auth_headers", ctx.session?.sessionId);
  const { sessionId, timestamp, signature, nonce } = headers;

  // Reject replayed requests (> 5min)
  if (!checkTimestamp(timestamp)) return denyAuth(log, path, "stale_timestamp", sessionId);

  const session = await getSession(sessionId);
  if (!session) return denyMissingSession(log, path, sessionId);

  // The raw input is covered by the HMAC; zod validates its shape in the procedure.
  const message = getMessage(
    type,
    signedPath,
    timestamp,
    nonce,
    input as unknown as Record<string, string>,
  );
  if (!(await signatureValid(session.rawAuthKey, signature, message))) {
    return denyAuth(log, path, "invalid_signature", sessionId);
  }

  // Atomic claim — fails if the nonce was already accepted within the active
  // window, which means this is a replay of a previously-valid request.
  const claimed = await claimNonce(nonce);
  if (!claimed) return denyAuth(log, path, "replay_detected", sessionId);

  // After the signature: only the session's holder learns why.
  if (session.disabled) {
    return denyAuth(log, path, "account_disabled", sessionId, "FORBIDDEN", ACCOUNT_DISABLED);
  }

  return { sessionId, session };
}

/**
 * SSE subscriptions sign their `connectionParams` (see
 * SUBSCRIPTION_SIGNATURE_PATH for why path and input aren't covered).
 * Deliberately does not extend the session TTL: a long-lived stream — or a
 * leaked connection URL — must not keep a session alive on its own.
 */
export const protectedSubscriptionProcedure = loggedProcedure.use(async (opts) => {
  const { sessionId, session } = await verifySignedRequest({
    ctx: opts.ctx,
    path: opts.path,
    type: opts.type,
    signedPath: SUBSCRIPTION_SIGNATURE_PATH,
    input: {},
  });

  return opts.next({
    ctx: { userId: session.userId, sessionId, emailVerified: session.emailVerified },
  });
});

export const protectedProcedure = loggedProcedure.use(async (opts) => {
  const { ctx, type, path, getRawInput } = opts;

  const { sessionId, session } = await verifySignedRequest({
    ctx,
    path,
    type,
    signedPath: path,
    input: await getRawInput(),
  });

  // Sliding expiration: any authenticated activity rolls the 24h TTL forward.
  void touchSession(sessionId, session).catch((err: unknown) =>
    ctx.req?.log?.warn({ err }, "auth.session_touch_failed"),
  );
  void recordActiveUser(session.userId).catch((err: unknown) =>
    ctx.req?.log?.warn({ err }, "metrics.active_user_failed"),
  );

  return opts.next({
    ctx: {
      userId: session.userId,
      sessionId,
      authenticatedAt: session.authenticatedAt,
      secondFactor: session.secondFactor === true,
      passwordless: session.passwordless === true,
      emailVerified: session.emailVerified,
    },
  });
});

/**
 * For key-material changes: requires an OPAQUE login within
 * FRESH_AUTH_WINDOW_MS. A device login never counts: it proves the device, not
 * the password.
 */
export const freshAuthProcedure = protectedProcedure.use(async (opts) => {
  const { ctx, path } = opts;
  const { authenticatedAt, passwordless } = ctx;

  if (passwordless || Date.now() - authenticatedAt > FRESH_AUTH_WINDOW_MS) {
    return denyAuth(ctx.req?.log, path, "stale_auth", ctx.sessionId, "FORBIDDEN");
  }

  return opts.next();
});

/** Sync and sharing: only once the account's email is verified (`EMAIL_UNVERIFIED`). */
export const verifiedProcedure = protectedProcedure.use(async (opts) => {
  await requireVerifiedSession(opts.ctx);
  return opts.next();
});

export const verifiedSubscriptionProcedure = protectedSubscriptionProcedure.use(async (opts) => {
  await requireVerifiedSession(opts.ctx);
  return opts.next();
});

async function requireVerifiedSession(ctx: Context & { userId: string; emailVerified: boolean }) {
  if (ctx.emailVerified) return;
  await requireVerifiedEmail(ctx.userId);
  // Without a mailer every account passes, verified or not: nothing to remember.
  if (!emailVerificationEnabled()) return;
  await cacheEmailVerified(ctx.userId).catch((err: unknown) =>
    ctx.req?.log?.warn({ err }, "auth.email_verified_cache_failed"),
  );
}
