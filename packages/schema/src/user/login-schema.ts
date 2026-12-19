import z from "zod";
import { canonicalBase64 } from "../base64-schema";
import { memberVaultSchema } from "../vault-schema";
import { emailSchema } from "./email-schema";
import { recoveryWrapSchema, serverKeyWrapSchema, userKeyPairSchema } from "./key-schema";
import { opaqueMessageSchema } from "./opaque-schema";

/**
 * FORBIDDEN message for an account an administrator disabled. Only given after the
 * password, device credential or recovery proof checked out, so it reveals no account.
 */
export const ACCOUNT_DISABLED = "account_disabled";

export const startLoginInputSchema = z.object({
  email: emailSchema,
  startLoginRequest: opaqueMessageSchema,
});

export const startLoginOutputSchema = z.object({
  loginResponse: z.string(),
  // Identifies this login handshake; must be passed back to finishLogin.
  attemptId: z.uuid(),
});

export const finishLoginInputSchema = z.object({
  email: emailSchema,
  attemptId: z.uuid(),
  finishLoginRequest: opaqueMessageSchema,
  // 32 bytes base64-encoded with padding
  authSalt: canonicalBase64().length(44),
});

/** What a completed login hands the client: the session and the account's keys. */
export const loginSuccessSchema = z.object({
  sessionId: z.string(),
  // Ties the device profile to the account (ADR 0001 D2), so a login into
  // another account is noticed before its keys meet this device's data.
  userId: z.string(),
  // Password logins only: a device login has no export key to open it with (ADR 0007).
  serverKeyWrap: serverKeyWrapSchema.optional(),
  // Cached on the device for a password reset while offline.
  recoveryKeys: recoveryWrapSchema,
  vaultKeys: z.array(memberVaultSchema),
  userKeyPair: userKeyPairSchema,
});

export type LoginSuccess = z.infer<typeof loginSuccessSchema>;

/**
 * The password was right, but the account has two-factor on: no session and
 * no keys until `login.verifySecondFactor` gets a code for `challengeId`.
 */
export const secondFactorChallengeSchema = z.object({
  secondFactorRequired: z.literal(true),
  challengeId: z.uuid(),
});

export const finishLoginOutputSchema = z.union([loginSuccessSchema, secondFactorChallengeSchema]);

export const verifySecondFactorInputSchema = z.object({
  challengeId: z.uuid(),
  // A 6-digit TOTP code or a backup code (spaces / dashes allowed).
  code: z.string().trim().min(1).max(32),
});

export const verifySecondFactorOutputSchema = loginSuccessSchema;
