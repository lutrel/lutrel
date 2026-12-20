import z from "zod";
import { linkedVaultInputSchema, MAX_VAULTS_PER_USER } from "../vault-schema";
import { emailSchema } from "./email-schema";
import { userKeyPairSchema, userKeySchema } from "./key-schema";
import { opaqueMessageSchema } from "./opaque-schema";

export const startRegistrationInputSchema = z.object({
  email: emailSchema,
  registrationRequest: opaqueMessageSchema,
  // One-time invite code; required only while REGISTRATION_DISABLED=true.
  invite: z.string().max(128).optional(),
});

export const startRegistrationOutputSchema = z.object({
  registrationResponse: z.string(),
});

/** At most this many vaults besides the personal one at registration (linking a local vault). */
export const MAX_REGISTRATION_VAULTS = MAX_VAULTS_PER_USER - 1;

/**
 * Finish registration
 */
export const finishRegistrationInputSchema = z.object({
  email: emailSchema,
  registrationRecord: opaqueMessageSchema,
  userKeys: userKeySchema,
  // The default vault: created together with the account (first key version, no
  // earlier keys), or a linked local vault's as it is (ADR 0001 D9).
  personalVault: linkedVaultInputSchema,
  // The sharing keypair (X-Wing + X25519, first key version).
  userKeyPair: userKeyPairSchema.extend({ keyVersion: z.literal(1) }),
  // Linking a local vault (ADR 0001 D9): its other vaults, uploaded with their keys as they are.
  vaults: z.array(linkedVaultInputSchema).max(MAX_REGISTRATION_VAULTS).optional(),
  invite: z.string().max(128).optional(),
});

export type FinishRegistrationInput = z.infer<typeof finishRegistrationInputSchema>;

/** Creating an account from a local vault (web + mobile; ADR 0001 D9, the secret key ADR 0008 D6). */
export const linkAccountFormSchema = z.object({
  email: z.email(),
  password: z.string().min(1),
  invite: z.string().max(128),
  secretKey: z.boolean(),
});

export type LinkAccountFormValues = z.infer<typeof linkAccountFormSchema>;
