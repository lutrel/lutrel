import type { RateLimitPluginOptions } from "@fastify/rate-limit";
import type { FastifyRequest } from "fastify";

/**
 * Per-IP requests a minute, one bucket each. Device logins have their own: they need a valid credential
 * and a signature, so they are no password guesses, and an unlock screen starts one ahead of each try.
 */
export const RATE_LIMITS = { auth: 10, deviceLogin: 30, general: 100 } as const;

export type RateLimitBucket = keyof typeof RATE_LIMITS;

const DEVICE_LOGIN_PATH_RE = /\/login\.(startDeviceLogin|finishDeviceLogin)(?=[/?]|$)/;
const AUTH_PATH_RE = /\/(login|register|recovery)\.[A-Za-z]+/;

export function rateLimitBucket(url: string): RateLimitBucket {
  if (DEVICE_LOGIN_PATH_RE.test(url)) return "deviceLogin";
  return AUTH_PATH_RE.test(url) ? "auth" : "general";
}

/** The plugin keeps one counter per key, so the bucket is part of it: a shared key would share the count. */
export const rateLimitOptions = {
  global: true,
  timeWindow: "1 minute",
  max: (req: FastifyRequest) => RATE_LIMITS[rateLimitBucket(req.url)],
  keyGenerator: (req: FastifyRequest) => `${rateLimitBucket(req.url)}:${req.ip}`,
} satisfies RateLimitPluginOptions;
