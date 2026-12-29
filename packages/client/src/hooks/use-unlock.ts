import {
  type BiometricKeyMaterial,
  deriveOpaquePassword,
  normalizeEmail,
  type SecretKey,
  wipe,
} from "@repo/crypto";
import type { AccountKeyMaterial, VaultUnlockInfo } from "@repo/schema";
import { type LocalProfile, secretsStore } from "@repo/store";
import { logError } from "@repo/util";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { pendingResetSecretKey } from "../account/pending-reset-key";
import { rekeyIfBelowFloor, wrapGivenAccountKeyForPassword } from "../account/rekey-password-keys";
import { chosenSecretKey, storeProvenSecretKey } from "../account/secret-key";
import type { PendingDeviceLogin, SecondFactorPrompt } from "../login";
import { staleDeviceCredentialKey } from "../preferences/preference-keys";
import { usePreferences } from "../providers/PreferencesProvider";
import { useSecondFactorPrompt } from "../providers/SecondFactorPromptProvider";
import { SessionContext } from "../providers/SessionProvider";
import { type ActiveProfile, useStore } from "../providers/StoreProvider";
import type { SecondFactorState } from "../second-factor";
import { BiometricGoneError, biometricAuthenticator } from "../util/biometric-authenticator";
import { derivePasswordKek } from "../util/derive-password-kek";
import { endServerSession } from "../util/end-server-session";
import { persistSession } from "../util/persist-session";
import { removeStaleDeviceCredential } from "../util/remove-stale-device-credential";
import { useTRPCClient } from "../util/trpc";
import {
  type ConnectResult,
  canReleaseOpaquePassword,
  useConnectServer,
} from "./use-connect-server";
import { hasDeviceLogin, useDeviceLogin } from "./use-device-login";
import { useLogin } from "./use-login";

/**
 * - `failed`: wrong password, or the key derivation failed
 * - `wrong_account`: offline, and no profile on this device has this email
 *   (adding an account needs the server)
 */
export type UnlockError = "failed" | "wrong_account";

type UnlockTarget = {
  active: ActiveProfile;
  profile: LocalProfile;
  material: AccountKeyMaterial;
};

export function useUnlock() {
  const [unlockError, setUnlockError] = useState<UnlockError>();
  const { unlockVault, unlockWithAccountKey, lock, networkOffline } = useContext(SessionContext);
  const store = useStore();
  const { loginUser } = useLogin();
  const contextPrompt = useSecondFactorPrompt();
  const { connect, connectWithDevice } = useConnectServer();
  const deviceLogin = useDeviceLogin();
  const trpc = useTRPCClient();
  const preferences = usePreferences();

  /**
   * After an online login (`loginUser`, server session attached): open the
   * account's profile (adding one for an account new to this device, ADR 0001
   * D2), wrap the account key the login opened under the typed password for this
   * device (ADR 0007 D3) and open the vault keys with it. Other profiles are never
   * touched. Resolves `false` when the server's wrap or a vault key doesn't open,
   * with the server session revoked again and nothing stored. Takes over and wipes
   * `info.accountKey`. `secretKey`: the one the login used (`null`: none), stored once the vault
   * opened (ADR 0008 D4, rule 1); absent, the stored key stays as it is.
   */
  async function unlock(info: VaultUnlockInfo, secretKey?: SecretKey | null): Promise<boolean> {
    setUnlockError(undefined);
    const { password, accountKey, recoveryKeys, vaultKeys, userKeyPair } = info;
    if (!accountKey) {
      logError("Vault unlock failed: the server's account key wrap didn't open");
      await failUnlock("failed");
      return false;
    }

    // A profile already here only gets to a login when its own wrap didn't open with the password.
    const passwordChanged = store.profiles.some((p) => p.userId === info.userId);
    let opened: ActiveProfile;
    try {
      const passwordWrap = await wrapGivenAccountKeyForPassword(password, accountKey);
      const material: AccountKeyMaterial = { ...passwordWrap, userKeyPair };
      opened = await store.openAccountProfile(
        { userId: info.userId, email: normalizeEmail(info.email) },
        material,
        vaultKeys,
        recoveryKeys,
        accountKey,
      );
    } catch (e) {
      logError("Opening the account's profile failed", e);
      wipe(accountKey);
      await failUnlock("failed");
      return false;
    }

    if (passwordChanged) await dropQuickUnlock(opened.entry.profileId);

    try {
      unlockWithAccountKey("linked", accountKey, vaultKeys, userKeyPair);
    } catch (e) {
      // A vault key or keypair that doesn't open with the account key.
      logError("Vault unlock failed", e);
      await failUnlock("failed");
      return false;
    }

    if (secretKey !== undefined)
      await storeProvenSecretKey(store, opened.entry.profileId, secretKey);
    // No OPAQUE password kept: enrolling uses the attached session.
    await persistSession(opened.entry.profileId);

    void removeStaleDeviceCredential(trpc, preferences, opened.entry.profileId);
    return true;
  }

  /** The password was changed elsewhere: what unlocked without it goes (ADR 0007 D3). */
  async function dropQuickUnlock(profileId: string) {
    try {
      await store.forgetQuickUnlock(profileId, { keepSession: true });
    } catch (e) {
      logError("Removing the biometric unlock failed", e);
    }
  }

  /**
   * Unlock the active profile with the password, without the server (ADR 0001
   * D2): the profile says whose vault it is, no email needed. A linked vault
   * then attaches server auth in the background; until that works the session
   * is `offline`.
   *
   * When the password doesn't open the local copy of a linked vault, it may
   * have been changed on another device: online, the server login decides.
   * Should the email now belong to another account, that account gets a
   * profile of its own; this one stays as it is.
   *
   * A linked profile's server login uses `secretKey` (`null`: none), else its stored key, and
   * the reconnect gets it with the kept OPAQUE password (ADR 0008 D4). A local vault uses none.
   * With a reset pending, the kept OPAQUE password is derived once the vault is open, with the key
   * sealed in the reset (D7).
   */
  async function unlockLocal(
    password: string,
    onSecondFactor?: SecondFactorPrompt,
    secretKey?: SecretKey | null,
  ): Promise<boolean> {
    setUnlockError(undefined);
    const active = store.current();
    if (!active?.profile || !active.accountKeyMaterial) {
      setUnlockError("failed");
      return false;
    }
    const target = { active, profile: active.profile, material: active.accountKeyMaterial };
    const key =
      target.profile.mode === "linked"
        ? await chosenSecretKey(store, active.entry.profileId, secretKey)
        : null;
    try {
      if (await unlockKeepingReconnect(target, password, key)) {
        await afterPasswordUnlock(target, password);
        return true;
      }

      const unlocked = await unlockOnServer(target, password, key, onSecondFactor);
      if (unlocked !== undefined) return unlocked;
      setUnlockError("failed");
      return false;
    } finally {
      if (key) wipe(key);
    }
  }

  /** Kept by the unlock for the reconnect (`useAutoReconnect`) and the biometric enrollment. */
  async function reconnectPassword(
    profile: LocalProfile,
    password: string,
    secretKey: SecretKey | null,
  ) {
    return profile.mode === "linked"
      ? await deriveOpaquePassword(password, profile.email, secretKey ?? undefined)
      : undefined;
  }

  /**
   * Open the vault with the password, keeping the reconnect's OPAQUE password: with a reset pending,
   * derived once the vault is open, with the key sealed in it (ADR 0008 D7).
   */
  async function unlockKeepingReconnect(
    target: UnlockTarget,
    password: string,
    key: SecretKey | null,
  ): Promise<boolean> {
    const { active, profile } = target;
    const resetPending = profile.mode === "linked" && active.pendingRecovery;
    const opaquePassword = resetPending
      ? undefined
      : await reconnectPassword(profile, password, key);
    if (!(await unlockWithPassword(active, password, opaquePassword, key))) {
      if (opaquePassword) wipe(opaquePassword);
      return false;
    }
    if (resetPending) await keepPendingResetPassword(target, password, key, secretsStore.lockEpoch);
    return true;
  }

  /**
   * The pending reset's OPAQUE password, kept with its sealed key; the given one if it doesn't open.
   * Kept only in the unlock of `epoch`: a lock meanwhile wiped the store, nothing goes back in.
   */
  async function keepPendingResetPassword(
    { active, profile }: UnlockTarget,
    password: string,
    fallback: SecretKey | null,
    epoch: number,
  ) {
    let sealed: SecretKey | null | undefined;
    try {
      sealed = await pendingResetSecretKey(active);
    } catch (e) {
      // The connect drops a reset that doesn't open (`finishPendingReset`).
      logError("The password reset made on this device couldn't be read", e);
    }
    const key = sealed === undefined ? fallback : sealed;
    try {
      const opaquePassword = await reconnectPassword(profile, password, key);
      if (!opaquePassword) return;
      if (secretsStore.lockEpoch === epoch && secretsStore.isVaultUnlocked)
        secretsStore.keepOpaquePassword(opaquePassword, undefined, key);
      else wipe(opaquePassword);
    } finally {
      if (sealed) wipe(sealed);
    }
  }

  async function afterPasswordUnlock(
    { active, profile, material }: UnlockTarget,
    password: string,
  ) {
    // Not the typed password: that one just opened the stored wrap, there is nothing to check.
    const opaquePassword =
      profile.mode === "linked" && !networkOffline ? secretsStore.copyOpaquePassword() : undefined;
    await persistSession(active.entry.profileId);
    void rekey(active, password, material);
    if (opaquePassword)
      void connect(opaquePassword).then((result) => {
        releaseIfDone(active)(result);
        if (result === "online")
          void removeStaleDeviceCredential(trpc, preferences, active.entry.profileId);
      });
  }

  /**
   * The password didn't open the local copy: online, the server login decides. Resolves
   * `undefined` when it can't (offline, or a wrong password).
   */
  async function unlockOnServer(
    { active, profile }: UnlockTarget,
    password: string,
    secretKey: SecretKey | null,
    onSecondFactor?: SecondFactorPrompt,
  ): Promise<boolean | undefined> {
    // A reset made here waits for the server: the old password must not undo it.
    if (profile.mode !== "linked" || networkOffline || active.pendingRecovery) return undefined;
    // A closed code prompt isn't a wrong password: no error for it.
    let cancelled = false;
    const ask = onSecondFactor ?? contextPrompt;
    const tracked: SecondFactorPrompt = Object.assign(
      async (state: SecondFactorState) => {
        const code = await ask(state);
        if (code === null) cancelled = true;
        return code;
      },
      { cancelled: ask.cancelled, done: ask.done },
    );
    const info = await loginUser(profile.email, password, tracked, secretKey);
    if (info) return await unlock(info, secretKey);
    return cancelled || ask.cancelled?.() ? false : undefined;
  }

  /**
   * Sign in by email + password, the way picking a profile would: when this
   * device has a profile for the email, it's opened and unlocked like a picked
   * one (`unlockLocal`: same data, no download). Resolves `undefined` when
   * there is none: the caller logs in to the server (`loginUser` + `unlock`),
   * which adds a profile. Offline that can't work: `wrong_account`.
   */
  async function unlockByEmail(
    email: string,
    password: string,
    onSecondFactor?: SecondFactorPrompt,
    secretKey?: SecretKey | null,
  ): Promise<boolean | undefined> {
    setUnlockError(undefined);
    const existing = store.profiles.find(
      (p) => p.mode === "linked" && p.email === normalizeEmail(email),
    );
    if (existing) {
      try {
        await store.selectProfile(existing.profileId);
      } catch (e) {
        logError("Opening the profile failed", e);
        setUnlockError("failed");
        return false;
      }
      return await unlockLocal(password, onSecondFactor, secretKey);
    }
    if (networkOffline) {
      setUnlockError("wrong_account");
      return false;
    }
    return undefined;
  }

  /**
   * Derive the KEK and open the local copy of the keyring; the unlock keeps `opaquePassword` with
   * the secret key it was derived with (`unlockVault`). Resolves `false` on a wrong password, with
   * it left to the caller.
   */
  async function unlockWithPassword(
    active: ActiveProfile,
    password: string,
    opaquePassword?: Uint8Array,
    secretKey: SecretKey | null = null,
  ): Promise<boolean> {
    const { profile, accountKeyMaterial: material } = active;
    if (!profile || !material) return false;
    try {
      const vaults = await active.vault.getVaults();
      unlockVault(
        profile.mode,
        await derivePasswordKek(password, material),
        material.encryptedAccountKey,
        material.accountKeyEncryptionNonce,
        vaults,
        material.userKeyPair,
        opaquePassword,
        secretKey,
      );
      return true;
    } catch (e) {
      logError("Vault unlock failed", e);
      return false;
    }
  }

  /** Raise a password wrap below the Argon2 floor, on the device only. */
  async function rekey(active: ActiveProfile, password: string, material: AccountKeyMaterial) {
    const { profileId } = active.entry;
    try {
      const rekeyed = await rekeyIfBelowFloor(password, material);
      if (!rekeyed) return;
      // A password changed meanwhile has its own wrap: this one would bring the old password back.
      const now = store.current();
      const stored = now?.accountKeyMaterial?.encryptedAccountKey;
      if (now?.entry.profileId !== profileId || stored !== material.encryptedAccountKey) return;
      await store.saveAccount(profileId, rekeyed, null);
    } catch (e) {
      logError("Storing the rekeyed password wrap failed", e);
    }
  }

  function releaseIfDone(active: ActiveProfile) {
    return (result: ConnectResult) => {
      if (canReleaseOpaquePassword(result, store.needsBiometricEnrollFor(active)))
        secretsStore.clearOpaquePassword();
    };
  }

  /**
   * After an online login the server session is already live, but a locked vault
   * can't use it: revoke it (best-effort) and drop its keys so the app doesn't sit
   * with a server session and a locked vault.
   */
  async function failUnlock(error: UnlockError) {
    setUnlockError(error);
    if (!secretsStore.hasServerSession) return;

    await endServerSession(trpc);
    lock();
  }

  /**
   * Unlock the active profile with the account key behind the platform
   * authenticator (web: WebAuthn PRF, desktop app: Touch ID). A linked profile's prompt (WebAuthn or Touch ID)
   * also signs a device login (`hasDeviceLogin`), which attaches server auth afterwards; without the server
   * the vault opens `offline`. An enrollment the OS dropped is forgotten (`BiometricGoneError`).
   */
  async function biometricUnlock() {
    const active = store.current();
    if (!active) return;
    const { profile, accountKeyMaterial: material, biometricKeyMaterial } = active;
    if (!biometricKeyMaterial || !profile || !material) return;

    const login = await takeDeviceLogin(profile, biometricKeyMaterial);
    const { accountKey, assertion } = await authenticateBiometric(
      active.entry.profileId,
      biometricKeyMaterial,
      login,
    );
    try {
      unlockWithAccountKey(
        profile.mode,
        accountKey,
        await active.vault.getVaults(),
        material.userKeyPair,
      );
    } catch (e) {
      // A vault key or keypair that doesn't open (or no personal vault).
      logError("Biometric vault unlock failed", e);
      login?.discard();
      setUnlockError("failed");
      throw e;
    }

    if (!login || !assertion) {
      login?.discard();
      return;
    }
    void connectWithDevice((session, email, ask) =>
      login.finish(assertion, session, email, ask),
    ).then((result) => deviceLogin.settle(login, result));
  }

  async function takeDeviceLogin(profile: LocalProfile, material: BiometricKeyMaterial) {
    return profile.mode === "linked" && hasDeviceLogin(material) && !networkOffline
      ? await deviceLogin.take(material.credentialId)
      : undefined;
  }

  async function authenticateBiometric(
    profileId: string,
    material: BiometricKeyMaterial,
    login: PendingDeviceLogin | undefined,
  ) {
    try {
      return await biometricAuthenticator().authenticate(material, {
        profileId,
        challenge: login?.challenge,
      });
    } catch (e) {
      login?.discard();
      // Offered again after the next password unlock.
      if (e instanceof BiometricGoneError) {
        // The material goes with the enrollment; the id is what the server still holds.
        if (hasDeviceLogin(material))
          preferences.set(staleDeviceCredentialKey(profileId), material.credentialId);
        await store.forgetQuickUnlock(profileId, { keepSession: true });
      }
      throw e;
    }
  }

  /** Start the biometric unlock's device login ahead of the click (see `useDeviceLogin`). */
  function prepareBiometricUnlock() {
    const active = store.current();
    const material = active?.biometricKeyMaterial;
    if (active?.profile?.mode === "linked" && hasDeviceLogin(material) && !networkOffline)
      deviceLogin.prepare(material.credentialId);
  }

  const clearUnlockError = useCallback(() => setUnlockError(undefined), []);

  return {
    unlockError,
    clearUnlockError,
    unlock,
    unlockLocal,
    unlockByEmail,
    biometricUnlock,
    prepareBiometricUnlock,
    dropPreparedUnlock: deviceLogin.drop,
  };
}

/**
 * The biometric unlock button's side: its device login is prepared while the
 * button is shown (and again after a failed try), dropped when it goes.
 */
export function useBiometricUnlock() {
  const { biometricUnlock, prepareBiometricUnlock, dropPreparedUnlock } = useUnlock();
  const prepareRef = useRef(prepareBiometricUnlock);
  prepareRef.current = prepareBiometricUnlock;
  const dropRef = useRef(dropPreparedUnlock);
  dropRef.current = dropPreparedUnlock;

  useEffect(() => {
    prepareRef.current();
    return () => dropRef.current();
  }, []);

  async function unlock() {
    try {
      await biometricUnlock();
    } catch (e) {
      prepareBiometricUnlock();
      throw e;
    }
  }

  return { unlock };
}
