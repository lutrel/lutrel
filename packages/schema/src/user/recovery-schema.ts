import z from "zod";
import { canonicalBase64 } from "../base64-schema";
import { emailSchema } from "./email-schema";
import { recoveryKeySchema, recoveryWrapSchema, userKeySchema } from "./key-schema";
import { opaqueMessageSchema } from "./opaque-schema";
import { passwordSchema } from "./password-schema";

/**
 * Start recovery: prove possession of the recovery key and begin a new OPAQUE
 * registration for the new password.
 */
export const startRecoveryInputSchema = z.object({
  email: emailSchema,
  recoveryAuthKey: canonicalBase64().length(44),
  registrationRequest: opaqueMessageSchema,
});

export const startRecoveryOutputSchema = z.object({
  attemptId: z.uuid(),
  registrationResponse: z.string(),
  recoveryKeys: recoveryWrapSchema,
});

/**
 * Finish recovery: replace the OPAQUE record and the key set (same account key,
 * new server wrap, new recovery key). Vault keys are untouched.
 */
export const finishRecoveryInputSchema = z.object({
  email: emailSchema,
  attemptId: z.uuid(),
  registrationRecord: opaqueMessageSchema,
  userKeys: userKeySchema,
});

/**
 * A password reset done on the device while the server was out of reach (a
 * linked profile, ADR 0001 D10 amended): what `finishRecovery` needs once
 * online. Kept encrypted under the account key (`sealedPendingRecoverySchema`).
 * `recoveryAuthKey` is the old recovery key's proof, never the key itself. The
 * server wrap is added when it is sent: offline there is no export key (ADR 0007).
 */
export const pendingRecoverySchema = z.object({
  recoveryAuthKey: canonicalBase64().length(44),
  recoveryKeys: recoveryKeySchema,
  /**
   * The secret key the reset chose (ADR 0008 D7), base64 of its canonical ASCII; `null`: none.
   * Sealed here, not in the platform store, which can't join the profile database's transaction.
   */
  secretKey: canonicalBase64().length(40).nullable(),
});

export const sealedPendingRecoverySchema = z.object({
  ciphertext: canonicalBase64(),
  nonce: canonicalBase64().length(32),
});

export type PendingRecovery = z.infer<typeof pendingRecoverySchema>;
export type SealedPendingRecovery = z.infer<typeof sealedPendingRecoverySchema>;

/**
 * A local vault's link with a secret key, written before its registration (ADR 0008 D4, Linking):
 * the key and the new recovery wrap + verifier the account gets. Kept encrypted under the account
 * key (`sealedPendingLinkSchema`) until a checked login stores them, a local recovery drops them, or
 * a link with another email replaces them.
 */
export const pendingLinkSchema = z.object({
  /** The account's normalized email. Not `emailSchema`: a refusal here would block every later link. */
  email: z.string(),
  /** Base64 of the key's canonical ASCII. */
  secretKey: canonicalBase64().length(40),
  recovery: recoveryKeySchema,
});

export const sealedPendingLinkSchema = sealedPendingRecoverySchema;

export type PendingLink = z.infer<typeof pendingLinkSchema>;
export type SealedPendingLink = SealedPendingRecovery;

/**
 * What "Create a vault" printed on the vault's own emergency kit, kept sealed under the account key
 * until the vault is linked or a local recovery voids that kit (ADR 0008 D4, Linking).
 */
export const vaultKitSchema = z.object({
  /** The normalized email on the kit. */
  email: z.string(),
  hasSecretKey: z.boolean(),
});

export const sealedVaultKitSchema = sealedPendingRecoverySchema;

export type VaultKit = z.infer<typeof vaultKitSchema>;
export type SealedVaultKit = SealedPendingRecovery;

const passwordFields = {
  password: passwordSchema,
  confirmPassword: z.string(),
};

const passwordsMatch = {
  path: ["confirmPassword"],
  message: "Passwords do not match",
};

/**
 * Recovery form (web + mobile). The recovery key is only trimmed here; the
 * client's `parseRecoveryKey` validates its encoding.
 */
export const recoverFormSchema = z
  .object({
    email: z.email(),
    recoveryKey: z.string().trim().min(1, "Enter your recovery key"),
    ...passwordFields,
  })
  .refine((v) => v.password === v.confirmPassword, passwordsMatch);

/**
 * Recovery of a vault on this device only (`local` profile): the form has the
 * same fields, but the (hidden) email isn't checked.
 */
export const localRecoverFormSchema = z
  .object({
    email: z.string(),
    recoveryKey: z.string().trim().min(1, "Enter your recovery key"),
    ...passwordFields,
  })
  .refine((v) => v.password === v.confirmPassword, passwordsMatch);

export type RecoverFormValues = z.infer<typeof recoverFormSchema>;
