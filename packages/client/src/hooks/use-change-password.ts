import { deriveOpaquePassword, type SecretKey, wipe } from "@repo/crypto";
import type { AccountKeyMaterial, PasswordKeySchema } from "@repo/schema";
import { type LocalProfile, secretsStore } from "@repo/store";
import { logError } from "@repo/util";
import { useCallback, useContext, useState } from "react";
import {
  changeAccountPassword,
  changeLocalPassword,
  freshLoginError,
  PasswordChangeFailedError,
  PasswordChangeUnconfirmedError,
} from "../account/change-password";
import { chosenSecretKey } from "../account/secret-key";
import type { SecondFactorPrompt } from "../login";
import { useSecondFactorPrompt } from "../providers/SecondFactorPromptProvider";
import { SessionContext } from "../providers/SessionProvider";
import { type ActiveProfile, useStore } from "../providers/StoreProvider";
import { persistSession } from "../util/persist-session";
import { useTRPCClient } from "../util/trpc";
import { canReleaseOpaquePassword, useConnectServer } from "./use-connect-server";

/**
 * - `wrong_password`: the current password is wrong
 * - `offline`: a linked vault without a server session; the change waits
 *   until it's online (ADR 0001 D10: the key sets would diverge otherwise)
 * - `throttled`: too many login attempts, retry later
 * - `second_factor`: the login's two-factor step didn't finish (closed, or ran out)
 * - `failed`: the server couldn't be reached or refused, or storing failed
 * - `unconfirmed`: the change got no answer and the server can't be reached to
 *   check; the next login with either password tells
 */
export type ChangePasswordError =
  | "wrong_password"
  | "offline"
  | "throttled"
  | "second_factor"
  | "failed"
  | "unconfirmed";

export const CHANGE_PASSWORD_ERROR_MESSAGES: Record<ChangePasswordError, string> = {
  wrong_password: "That's not your current password.",
  offline:
    "Changing the password of an online account needs a connection to the server. Try again once you're online.",
  throttled: "Too many attempts. Please wait and try again.",
  second_factor:
    "The two-factor step of the sign-in didn't finish. Your current password still works.",
  failed: "The password couldn't be changed. Your current password still works.",
  unconfirmed:
    "The server didn't confirm the change. Sign in with your new password next time; if that doesn't work, your current password still does.",
};

type ChangeTarget = {
  active: ActiveProfile;
  profile: LocalProfile;
  material: AccountKeyMaterial;
};

/** Whose login the change reconnects with: the email and the secret key it keeps (`null`: none). */
type ReconnectAccount = { email: string; secretKey: SecretKey | null };

/** The active profile with what a password change needs, while its vault is unlocked. */
function unlockedTarget(active: ActiveProfile | null): ChangeTarget | undefined {
  if (!active?.profile || !active.accountKeyMaterial || !secretsStore.isVaultUnlocked)
    return undefined;
  return { active, profile: active.profile, material: active.accountKeyMaterial };
}

/**
 * Only the account key wrap changes, in both modes; a linked profile needs `online`. See
 * docs/architecture/auth.md (Password change). `onSecondFactor` defaults to `SecondFactorPromptProvider`.
 */
export function useChangePassword(onSecondFactor?: SecondFactorPrompt) {
  const [changeError, setChangeError] = useState<ChangePasswordError>();
  const [changing, setChanging] = useState(false);
  const { mode, networkOffline, attachServer, detachServer } = useContext(SessionContext);
  const store = useStore();
  const trpc = useTRPCClient();
  const contextPrompt = useSecondFactorPrompt();
  const prompt = onSecondFactor ?? contextPrompt;
  const { connect } = useConnectServer(onSecondFactor);

  /** A linked vault that can't reach the server right now. */
  const blocked = mode === "offline" || (mode === "online" && networkOffline);

  /** Resolves whether the password was changed. */
  async function changePassword(currentPassword: string, newPassword: string): Promise<boolean> {
    setChangeError(undefined);
    setChanging(true);
    try {
      const error = await change(currentPassword, newPassword);
      setChangeError(error);
      return error === undefined;
    } finally {
      setChanging(false);
    }
  }

  async function change(
    currentPassword: string,
    newPassword: string,
  ): Promise<ChangePasswordError | undefined> {
    const target = unlockedTarget(store.current());
    if (!target) return "failed";
    if (target.profile.mode === "linked" && (blocked || !secretsStore.hasServerSession))
      return "offline";

    // A password change keeps the stored secret key (ADR 0008 D6); a local vault has none.
    const secretKey =
      target.profile.mode === "linked"
        ? await chosenSecretKey(store, target.active.entry.profileId)
        : null;
    try {
      let changed: AccountKeyMaterial;
      try {
        changed = await changedKeyMaterial(target, currentPassword, newPassword, secretKey);
      } catch (e) {
        return await changeFailed(e, target, currentPassword, newPassword, secretKey);
      }
      return await storeChange(target, changed, newPassword, secretKey);
    } finally {
      if (secretKey) wipe(secretKey);
    }
  }

  function changedKeyMaterial(
    { active, profile, material }: ChangeTarget,
    currentPassword: string,
    newPassword: string,
    secretKey: SecretKey | null,
  ): Promise<AccountKeyMaterial> {
    if (profile.mode === "local")
      return changeLocalPassword(material, currentPassword, newPassword);
    return changeAccountPassword(
      trpc,
      attachServer,
      profile,
      material,
      currentPassword,
      newPassword,
      prompt,
      () => persistSession(active.entry.profileId, { withoutServer: true }),
      secretKey ?? undefined,
    );
  }

  async function changeFailed(
    e: unknown,
    { active, profile }: ChangeTarget,
    currentPassword: string,
    newPassword: string,
    secretKey: SecretKey | null,
  ): Promise<ChangePasswordError | undefined> {
    if (e instanceof PasswordChangeUnconfirmedError && profile.mode === "linked")
      return await confirmChange(
        active,
        { email: profile.email, secretKey },
        currentPassword,
        newPassword,
        e.material,
      );
    // Refused: the attached session still works; the persisted login went out without it before
    // the fresh login, as on every linked change.
    if (profile.mode === "linked") {
      // The fresh login ended the session but attaching its own one failed.
      if (!secretsStore.hasServerSession) detachServer();
      await persistSession(active.entry.profileId);
    }
    const loginError = freshLoginError(e);
    if (loginError) return loginError;
    if (!(e instanceof PasswordChangeFailedError)) logError("Password change failed", e);
    return "failed";
  }

  async function storeChange(
    { active, profile }: ChangeTarget,
    changed: AccountKeyMaterial,
    newPassword: string,
    secretKey: SecretKey | null,
  ): Promise<ChangePasswordError | undefined> {
    try {
      await store.saveAccount(active.entry.profileId, changed, await active.vault.getVaults());
    } catch (e) {
      // Linked: the server has the new password, and the next unlock with it
      // falls back to the server login. Local: the old password still works.
      logError("Storing the new password wrap failed", e);
      return "failed";
    }

    if (profile.mode === "linked") await dropRevokedSession(active);
    await dropQuickUnlock(active);
    if (profile.mode === "linked")
      await reconnect({ email: profile.email, secretKey }, newPassword);
    return undefined;
  }

  /**
   * The change got no answer: a login with the new password tells whether the
   * server took it (it then stores `changed`, kept with that password, and drops
   * the quick unlocks, `useConnectServer`). When it didn't, go back online with
   * the current password.
   */
  async function confirmChange(
    active: ActiveProfile,
    account: ReconnectAccount,
    currentPassword: string,
    newPassword: string,
    changed: AccountKeyMaterial,
  ): Promise<ChangePasswordError | undefined> {
    // Kept on when the result is unknown: `useAutoReconnect` tries it once it can.
    await keepForReconnect(account, newPassword, changed);
    await dropRevokedSession(active);
    const result = await connect(newPassword, account.secretKey);
    if (result === "online") {
      secretsStore.clearOpaquePassword();
      return undefined;
    }
    if (result === "rejected") {
      secretsStore.clearOpaquePassword();
      const restored = await connect(currentPassword, account.secretKey);
      if (restored !== "online") await keepForReconnect(account, currentPassword);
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
   * The change revoked every session: log in again with the new password.
   * When that doesn't work now, `useAutoReconnect` retries with the OPAQUE
   * password kept in memory. Biometric enrollment comes with the next unlock,
   * so it doesn't keep it around.
   */
  async function reconnect(account: ReconnectAccount, newPassword: string) {
    await keepForReconnect(account, newPassword);
    const result = await connect(newPassword, account.secretKey);
    if (canReleaseOpaquePassword(result, false)) secretsStore.clearOpaquePassword();
  }

  async function keepForReconnect(
    { email, secretKey }: ReconnectAccount,
    password: string,
    passwordKeys?: PasswordKeySchema,
  ) {
    const epoch = secretsStore.lockEpoch;
    const opaquePassword = await deriveOpaquePassword(password, email, secretKey ?? undefined);
    if (secretsStore.lockEpoch === epoch)
      secretsStore.keepOpaquePassword(opaquePassword, passwordKeys, secretKey);
    else wipe(opaquePassword);
  }

  const clearChangeError = useCallback(() => setChangeError(undefined), []);

  return { changePassword, changeError, clearChangeError, changing, blocked };
}
