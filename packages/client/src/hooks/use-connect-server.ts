import { deriveOpaquePassword, type SecretKey, wipe } from "@repo/crypto";
import type {
  AccountKeyMaterial,
  MemberVault,
  PasswordKeySchema,
  PendingRecovery,
} from "@repo/schema";
import { type LocalProfile, sameVaults, secretsStore } from "@repo/store";
import { logError } from "@repo/util";
import { useContext, useRef } from "react";
import { opensPasswordWrap } from "../account/change-password";
import { HeldSession } from "../account/held-session";
import { wrapAccountKeyForPassword } from "../account/rekey-password-keys";
import { chosenSecretKey, storeProvenSecretKey } from "../account/secret-key";
import { ServerKeyringMismatchError, verifyReconnect } from "../account/verify-server-keyring";
import {
  type AccountLogin,
  DeviceLoginRejectedError,
  type LoginSessionFn,
  LoginThrottledError,
  loginWithOpaquePassword,
  OpaqueLoginFailedError,
  SecondFactorCancelledError,
  SecondFactorExpiredError,
  type SecondFactorPrompt,
} from "../login";
import { useSecondFactorPrompt } from "../providers/SecondFactorPromptProvider";
import { SessionContext } from "../providers/SessionProvider";
import { type ActiveProfile, reloadVaultKeys, useStore } from "../providers/StoreProvider";
import {
  finishPendingRecovery,
  parsePendingRecovery,
  pendingSecretKey,
  RecoveryFailedError,
} from "../recover";
import { promptSince } from "../second-factor";
import { persistSession } from "../util/persist-session";
import { useTRPCClient } from "../util/trpc";

/**
 * - `online`: server auth is attached
 * - `rejected`: the server refused the password (or device credential), or the
 *   account behind the email isn't this vault's. Retrying with the same
 *   credential won't help.
 * - `throttled`: too many login attempts, retry later
 * - `unreachable`: network or server error, retry later
 * - `cancelled`: the vault was locked (or isn't linked) before it finished
 * - `second_factor`: the account has two-factor on and the code prompt was
 *   closed (or ran out); connect again to be asked again
 */
export type ConnectResult =
  | "online"
  | "rejected"
  | "throttled"
  | "unreachable"
  | "cancelled"
  | "second_factor";

/**
 * Whether the OPAQUE password kept in memory for reconnecting can go: it got
 * us online, or it never will. Biometric enrollment still needs it to get online.
 */
export function canReleaseOpaquePassword(result: ConnectResult, needsBiometricEnroll: boolean) {
  return (result === "online" || result === "rejected") && !needsBiometricEnroll;
}

/** Logs in to the server for the profile's email, handing the session to `session`. */
export type ServerLogin = (
  session: LoginSessionFn,
  email: string,
  onSecondFactor: SecondFactorPrompt,
) => Promise<AccountLogin>;

type LinkedProfile = Extract<LocalProfile, { mode: "linked" }>;

type AttachTarget = { active: ActiveProfile; profile: LinkedProfile; stored: AccountKeyMaterial };

/**
 * This device's new password wrap when the login's password isn't the one of the stored wrap;
 * asked only once the login opened the server's wrap to the unlocked account key (ADR 0007 D3).
 */
type NewPasswordWrap = (stored: AccountKeyMaterial) => Promise<PasswordKeySchema | undefined>;

/** The secret key the login derived with (`null`: none); undefined while unknown. */
type UsedSecretKey = () => SecretKey | null | undefined;

type AttachAttempt = {
  session: HeldSession;
  epoch: number;
  newWrap?: NewPasswordWrap;
  usedKey?: UsedSecretKey;
};

type CheckedKeys = { cachedVaults: MemberVault[]; newWrap?: PasswordKeySchema };

// One connect at a time, app-wide: the unlock and `useAutoReconnect` can both
// try right after an unlock, and a second login would only race the first (and
// count twice against the login throttle). Keyed by the lock epoch, so an
// unlock after a lock never joins a connect of the previous one.
let inFlight: { epoch: number; result: Promise<ConnectResult> } | null = null;

/**
 * Attaches a session only once it is this vault's account and the vault is still unlocked; see
 * docs/architecture/auth.md (login, reconnect). `onSecondFactor` defaults to `SecondFactorPromptProvider`.
 */
export function useConnectServer(onSecondFactor?: SecondFactorPrompt) {
  const { attachServer } = useContext(SessionContext);
  const store = useStore();
  const trpc = useTRPCClient();
  const contextPrompt = useSecondFactorPrompt();
  const prompt = onSecondFactor ?? contextPrompt;
  // The caller may hold an older render's `connect` (effects, promises).
  const storeRef = useRef(store);
  storeRef.current = store;

  /**
   * `credential`: the password as typed, or an OPAQUE password
   * (`deriveOpaquePassword`), which `connect` takes over and wipes. Only the
   * typed password can replace a stored wrap it doesn't open (changed elsewhere).
   * The typed password is derived with `secretKey` (`null`: none), else the stored key; an
   * OPAQUE password the kept one is, with the key kept with it (ADR 0008 D4). The login stores
   * that key (rule 1). Never throws.
   *
   * An OPAQUE password joins a connect in flight. A typed one may differ from what that connect
   * uses: it runs after it, and logs in only if it didn't get online.
   */
  function connect(
    credential: string | Uint8Array,
    secretKey?: SecretKey | null,
  ): Promise<ConnectResult> {
    // A copy: the connect may start after awaits, and the caller wipes its own.
    const key = secretKey?.slice() ?? secretKey;
    const typed = typeof credential === "string";
    const joined = join((epoch) => attachPassword(credential, epoch, key), typed);
    if (!joined.started && key) wipe(key);
    if (!joined.started && credential instanceof Uint8Array) wipe(credential);
    return joined.result;
  }

  /**
   * Attach with a device login whose assertion is already signed
   * (`PendingDeviceLogin.finish`). Joining a connect in flight leaves the
   * login unused: the caller discards it. Never throws.
   */
  function connectWithDevice(login: ServerLogin): Promise<ConnectResult> {
    return join((epoch) => attach(login, epoch)).result;
  }

  /** `queue`: run after a connect in flight instead of joining it, never beside it. */
  function join(start: (epoch: number) => Promise<ConnectResult>, queue = false) {
    const epoch = secretsStore.lockEpoch;
    const running = inFlight?.epoch === epoch ? inFlight.result : undefined;
    if (running && !queue) return { started: false, result: running };
    const result = (running ? running.then(() => start(epoch)) : start(epoch)).finally(() => {
      if (inFlight?.result === result) inFlight = null;
    });
    inFlight = { epoch, result };
    return { started: true, result };
  }

  /** Whether the unlock this connect was started for is still there. */
  function stillUnlocked(epoch: number) {
    return secretsStore.lockEpoch === epoch && secretsStore.isVaultUnlocked;
  }

  async function attachPassword(
    credential: string | Uint8Array,
    epoch: number,
    secretKey: SecretKey | null | undefined,
  ): Promise<ConnectResult> {
    let kept: PasswordKeySchema | undefined;
    let used: SecretKey | null | undefined;
    const newWrap: NewPasswordWrap = async (stored) => {
      if (kept || typeof credential !== "string") return kept;
      return (await opensPasswordWrap(credential, stored))
        ? undefined
        : await wrapAccountKeyForPassword(credential);
    };
    try {
      return await attach(
        async (session, email, ask) => {
          const reset = await pendingReset();
          let opaquePassword: Uint8Array;
          if (typeof credential === "string") {
            // The key sealed in a pending reset wins over the given and the stored one (ADR 0008 D4).
            used = reset ? pendingSecretKey(reset.pending) : await givenOrStoredKey(secretKey);
            opaquePassword = await deriveOpaquePassword(credential, email, used ?? undefined);
          } else {
            used = secretsStore.keptSecretKey(credential);
            opaquePassword = credential;
          }
          kept = secretsStore.keptPasswordKeys(opaquePassword);
          try {
            if (reset) await finishPendingReset(email, opaquePassword, reset);
            return await loginWithOpaquePassword(trpc, session, email, opaquePassword, ask);
          } finally {
            wipe(opaquePassword);
          }
        },
        epoch,
        newWrap,
        () => used,
      );
    } finally {
      if (credential instanceof Uint8Array) wipe(credential);
      if (used) wipe(used);
      if (secretKey) wipe(secretKey);
    }
  }

  async function givenOrStoredKey(secretKey: SecretKey | null | undefined) {
    const profileId = storeRef.current.current()?.entry.profileId;
    return profileId ? await chosenSecretKey(storeRef.current, profileId, secretKey) : null;
  }

  async function attach(
    login: ServerLogin,
    epoch: number,
    newWrap?: NewPasswordWrap,
    usedKey?: UsedSecretKey,
  ): Promise<ConnectResult> {
    if (!stillUnlocked(epoch)) return "cancelled";
    if (secretsStore.hasServerSession) return "online";
    // The profile that is unlocked now: switching profiles locks first.
    const active = storeRef.current.current();
    const profile = active?.profile;
    if (!active || profile?.mode !== "linked") return "cancelled";
    const stored = active.accountKeyMaterial;
    if (!stored) {
      logError("The unlocked profile holds no key material to check the server's against");
      return "unreachable";
    }

    // Hold the session back until it's checked. A session that is never
    // attached is never used, and dies via its TTL.
    const session = new HeldSession();
    try {
      return await attachHeld({ active, profile, stored }, login, {
        session,
        epoch,
        newWrap,
        usedKey,
      });
    } finally {
      session.release();
    }
  }

  async function attachHeld(
    target: AttachTarget,
    login: ServerLogin,
    attempt: AttachAttempt,
  ): Promise<ConnectResult> {
    let info: AccountLogin;
    try {
      const ask = promptSince(prompt, attempt.epoch);
      info = await login(attempt.session.hold, target.profile.email, ask);
    } catch (e) {
      return loginFailure(e);
    }
    let checked: CheckedKeys | ConnectResult;
    try {
      const refused = loginRefusal(target.profile, info, attempt);
      if (refused) return refused;
      checked = await checkedServerKeys(target, info, attempt);
    } finally {
      if (info.accountKey) wipe(info.accountKey);
    }
    if (typeof checked === "string") return checked;
    if (!stillUnlocked(attempt.epoch)) return "cancelled";
    return await adoptSession(target, info, checked, attempt);
  }

  /** Why a login can't be used: not this vault's account, or the vault was locked meanwhile. */
  function loginRefusal(
    profile: LinkedProfile,
    info: AccountLogin,
    { session, epoch }: AttachAttempt,
  ): ConnectResult | undefined {
    if (!session.isHeld) return "unreachable";

    // The email now belongs to another account (e.g. re-registered after a
    // server reset). Its keys and data must never meet this vault's.
    if (info.userId !== profile.userId) {
      logError("The server account no longer matches this device's vault");
      return "rejected";
    }
    // Re-check: the vault may have been locked during the login.
    return stillUnlocked(epoch) ? undefined : "cancelled";
  }

  async function checkedServerKeys(
    { active, stored }: AttachTarget,
    info: AccountLogin,
    { epoch, newWrap }: AttachAttempt,
  ): Promise<CheckedKeys | ConnectResult> {
    try {
      const cachedVaults = await active.vault.getVaults();
      checkServerKeys(info);
      return { cachedVaults, newWrap: await newWrap?.(stored) };
    } catch (e) {
      if (!stillUnlocked(epoch)) return "cancelled";
      if (e instanceof ServerKeyringMismatchError) {
        logError("The server's keys don't open this device's vault", e);
        return "rejected";
      }
      logError("Checking the server's keys failed", e);
      return "unreachable";
    }
  }

  async function adoptSession(
    { active, stored }: AttachTarget,
    info: AccountLogin,
    { cachedVaults, newWrap }: CheckedKeys,
    attempt: AttachAttempt,
  ): Promise<ConnectResult> {
    const { session, epoch } = attempt;
    const { profileId } = active.entry;
    if (!(await keepProvenKey(profileId, attempt))) return "cancelled";
    try {
      // First: cut off in between, the next connect finds the old wrap and does both again.
      if (newWrap) await dropQuickUnlock(profileId);
      // Read with no await before the save: a floor rekey may store another wrap meanwhile.
      const latest = storeRef.current.current()?.accountKeyMaterial ?? stored;
      const material = { ...latest, ...newWrap, userKeyPair: info.userKeyPair };
      await storeRef.current.saveAccount(profileId, material, info.vaultKeys, {
        recoveryWrap: info.recoveryKeys,
      });
      if (!stillUnlocked(epoch)) return "cancelled";
      if (!sameVaults(cachedVaults, info.vaultKeys)) reloadVaultKeys(info.vaultKeys);

      await session.attach(attachServer);
    } catch (e) {
      logError("Connecting to the server failed", e);
      return "unreachable";
    }

    await persistSession(profileId);
    return "online";
  }

  /** Store the key this login proved (ADR 0008 D4, rule 1); false once the vault was locked meanwhile. */
  async function keepProvenKey(profileId: string, { usedKey, epoch }: AttachAttempt) {
    // A device login derives no key, so it stores none.
    const used = usedKey?.();
    if (used !== undefined) await storeProvenSecretKey(storeRef.current, profileId, used);
    return stillUnlocked(epoch);
  }

  function checkServerKeys(info: AccountLogin) {
    const accountKey = secretsStore.exportAccountKey();
    try {
      verifyReconnect(accountKey, info);
    } finally {
      wipe(accountKey);
    }
  }

  /** The password is a new one: what unlocked without it goes (ADR 0007 D3). */
  async function dropQuickUnlock(profileId: string) {
    try {
      await storeRef.current.forgetQuickUnlock(profileId, { keepSession: true });
    } catch (e) {
      logError("Removing the biometric unlock failed", e);
    }
  }

  /**
   * Before the login: until the server has the reset, only the old password logs in. Taken, its
   * sealed secret key is stored before the reset is cleared (ADR 0008 D7). See
   * docs/architecture/auth.md (Recovery, linked profile).
   */
  async function finishPendingReset(
    email: string,
    opaquePassword: Uint8Array,
    { profileId, pending }: PendingReset,
  ) {
    try {
      await finishPendingRecovery(trpc, email, opaquePassword, pending, (exportKey) =>
        secretsStore.wrapAccountKeyForServer(exportKey),
      );
      const secretKey = pendingSecretKey(pending);
      try {
        await storeProvenSecretKey(storeRef.current, profileId, secretKey);
      } finally {
        if (secretKey) wipe(secretKey);
      }
    } catch (e) {
      if (!(e instanceof RecoveryFailedError)) throw e;
      logError("The server refused the password reset made on this device");
    }
    await storeRef.current.clearPendingRecovery(profileId);
  }

  /** The active profile's reset made on this device, opened; one that doesn't open is dropped. */
  async function pendingReset(): Promise<PendingReset | undefined> {
    const active = storeRef.current.current();
    const sealed = active?.pendingRecovery ? await active.vault.getPendingRecovery() : null;
    if (!active || !sealed) return undefined;
    const { profileId } = active.entry;
    try {
      return { profileId, pending: parsePendingRecovery(secretsStore.openPendingRecovery(sealed)) };
    } catch (e) {
      if (!secretsStore.isVaultUnlocked) throw e;
      logError("The password reset made on this device couldn't be read", e);
      await storeRef.current.clearPendingRecovery(profileId);
      return undefined;
    }
  }

  return { connect, connectWithDevice };
}

type PendingReset = { profileId: string; pending: PendingRecovery };

function loginFailure(e: unknown): ConnectResult {
  if (e instanceof OpaqueLoginFailedError || e instanceof DeviceLoginRejectedError)
    return "rejected";
  if (e instanceof SecondFactorCancelledError || e instanceof SecondFactorExpiredError)
    return "second_factor";
  if (e instanceof LoginThrottledError) return "throttled";
  return "unreachable";
}
