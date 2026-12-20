import { deriveOpaquePassword, type SecretKey, wipe } from "@repo/crypto";
import type { PasswordKeySchema } from "@repo/schema";
import { secretsStore } from "@repo/store";
import { logError } from "@repo/util";
import { useContext } from "react";
import type { SecondFactorPrompt } from "../login";
import { useSecondFactorPrompt } from "../providers/SecondFactorPromptProvider";
import { SessionContext } from "../providers/SessionProvider";
import { type ActiveProfile, useStore } from "../providers/StoreProvider";
import { persistSession } from "../util/persist-session";
import { canReleaseOpaquePassword, useConnectServer } from "./use-connect-server";

/**
 * Whose login a change reconnects with: the email, and the secret key the account had before the
 * change and has after it (`null`: none; the same key for a password change).
 */
export type ChangedAccount = {
  email: string;
  currentKey: SecretKey | null;
  newKey: SecretKey | null;
};

/**
 * What a linked account's password change does around the server's answer, shared by the password
 * and the secret key change (ADR 0008 D6). See docs/architecture/auth.md (Password change).
 * `onSecondFactor` defaults to `SecondFactorPromptProvider`.
 */
export function useLinkedChange(onSecondFactor?: SecondFactorPrompt) {
  const { detachServer } = useContext(SessionContext);
  const store = useStore();
  const contextPrompt = useSecondFactorPrompt();
  const { connect } = useConnectServer(onSecondFactor);

  /** The fresh login's prompt for a code. */
  const prompt = onSecondFactor ?? contextPrompt;

  /** The persisted login goes out without the server session before the fresh login ends it. */
  function beforeLogin(active: ActiveProfile) {
    return () => persistSession(active.entry.profileId, { withoutServer: true });
  }

  /**
   * Refused: the attached session still works; the persisted login went out without it before the
   * fresh login, as on every linked change.
   */
  async function keepRefusedSession(active: ActiveProfile) {
    // The fresh login ended the session but attaching its own one failed.
    if (!secretsStore.hasServerSession) detachServer();
    await persistSession(active.entry.profileId);
  }

  /**
   * The change got no answer: a login with the new password and key tells whether the server took
   * it (it then stores `changed`, kept with that password, the key and the key set's recovery wrap;
   * `useConnectServer` drops the quick unlocks only with a new password wrap, so a key change drops
   * them itself). When it didn't, go back online with the current password and key.
   */
  async function confirmChange(
    active: ActiveProfile,
    account: ChangedAccount,
    currentPassword: string,
    newPassword: string,
    changed?: PasswordKeySchema,
  ): Promise<"failed" | "unconfirmed" | undefined> {
    // Kept on when the result is unknown: `useAutoReconnect` tries it once it can.
    await keepForReconnect(account.email, newPassword, account.newKey, changed);
    await dropRevokedSession(active);
    const result = await connect(newPassword, account.newKey);
    if (result === "online") {
      secretsStore.clearOpaquePassword();
      return undefined;
    }
    if (result === "rejected") {
      secretsStore.clearOpaquePassword();
      const restored = await connect(currentPassword, account.currentKey);
      if (restored !== "online")
        await keepForReconnect(account.email, currentPassword, account.currentKey);
      return "failed";
    }
    return "unconfirmed";
  }

  /** The change revoked every session (the persisted mobile login went out without it before the
   * fresh login: restored, an ended or revoked one would sign the vault out). */
  async function dropRevokedSession(active: ActiveProfile) {
    detachServer();
    await persistSession(active.entry.profileId);
  }

  /** The persisted mobile login holds the account key, not the password: it stays (the connect
   * that follows writes its new session). */
  async function dropQuickUnlock(active: ActiveProfile) {
    try {
      await store.forgetQuickUnlock(active.entry.profileId, { keepSession: true });
    } catch (e) {
      logError("Removing the biometric unlock failed", e);
    }
  }

  /**
   * The change revoked every session: log in again with the new password and key, which stores
   * the key (ADR 0008 D4, rule 1). When that doesn't work now, `useAutoReconnect` retries with the
   * OPAQUE password kept in memory, and its key. Biometric enrollment comes with the next unlock,
   * so it doesn't keep it around.
   */
  async function reconnect(account: ChangedAccount, newPassword: string) {
    await keepForReconnect(account.email, newPassword, account.newKey);
    const result = await connect(newPassword, account.newKey);
    if (canReleaseOpaquePassword(result, false)) secretsStore.clearOpaquePassword();
  }

  async function keepForReconnect(
    email: string,
    password: string,
    secretKey: SecretKey | null,
    passwordKeys?: PasswordKeySchema,
  ) {
    const epoch = secretsStore.lockEpoch;
    const opaquePassword = await deriveOpaquePassword(password, email, secretKey ?? undefined);
    if (secretsStore.lockEpoch === epoch)
      secretsStore.keepOpaquePassword(opaquePassword, passwordKeys, secretKey);
    else wipe(opaquePassword);
  }

  return {
    prompt,
    beforeLogin,
    keepRefusedSession,
    confirmChange,
    dropRevokedSession,
    dropQuickUnlock,
    reconnect,
  };
}
