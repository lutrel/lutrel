import { deriveOpaquePassword, wipe } from "@repo/crypto";
import type { AccountKeyMaterial, MemberVault, PendingRecovery } from "@repo/schema";
import { type LocalProfile, sameVaults, secretsStore } from "@repo/store";
import { logError } from "@repo/util";
import { useContext, useRef } from "react";
import { HeldSession } from "../account/held-session";
import { storeRekeyedWrap } from "../account/store-rekeyed-wrap";
import { reconnectKeyMaterial, ServerKeyringMismatchError } from "../account/verify-server-keyring";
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
import { finishPendingRecovery, parsePendingRecovery, RecoveryFailedError } from "../recover";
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

type AttachOutcome = { result: ConnectResult; profileId?: string; info?: AccountLogin };

type LinkedProfile = Extract<LocalProfile, { mode: "linked" }>;

type AttachTarget = { active: ActiveProfile; profile: LinkedProfile; stored: AccountKeyMaterial };

type AttachAttempt = { session: HeldSession; epoch: number; password?: string };

type CheckedKeys = { cachedVaults: MemberVault[]; material: AccountKeyMaterial };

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
   * typed password can raise a password wrap below the Argon2 floor.
   * Never throws.
   */
  function connect(credential: string | Uint8Array): Promise<ConnectResult> {
    const joined = join((epoch) => attachPassword(credential, epoch));
    if (!joined.started && credential instanceof Uint8Array) wipe(credential);
    return joined.result;
  }

  /**
   * Attach with a device login whose assertion is already signed
   * (`PendingDeviceLogin.finish`). Joining a connect in flight leaves the
   * login unused: the caller discards it. Never throws.
   */
  function connectWithDevice(login: ServerLogin): Promise<ConnectResult> {
    return join(async (epoch) => (await attach(login, epoch)).result).result;
  }

  function join(start: (epoch: number) => Promise<ConnectResult>) {
    const epoch = secretsStore.lockEpoch;
    if (inFlight?.epoch === epoch) return { started: false, result: inFlight.result };
    const result = start(epoch).finally(() => {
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
  ): Promise<ConnectResult> {
    try {
      const { result, profileId, info } = await attach(
        async (session, email, ask) => {
          const opaquePassword =
            typeof credential === "string"
              ? await deriveOpaquePassword(credential, email)
              : credential;
          try {
            await finishPendingReset(email, opaquePassword);
            return await loginWithOpaquePassword(trpc, session, email, opaquePassword, ask);
          } finally {
            wipe(opaquePassword);
          }
        },
        epoch,
        typeof credential === "string" ? credential : undefined,
      );
      if (result === "online" && typeof credential === "string" && profileId && info)
        void storeRekeyedWrap(trpc, storeRef.current, profileId, credential, {
          ...info.userPasswordKeys,
          userKeyPair: info.userKeyPair,
        });
      return result;
    } finally {
      if (credential instanceof Uint8Array) wipe(credential);
    }
  }

  /** `password`: the typed one, which can check a password wrap that changed on the server. */
  async function attach(
    login: ServerLogin,
    epoch: number,
    password?: string,
  ): Promise<AttachOutcome> {
    if (!stillUnlocked(epoch)) return { result: "cancelled" };
    if (secretsStore.hasServerSession) return { result: "online" };
    // The profile that is unlocked now: switching profiles locks first.
    const active = storeRef.current.current();
    const profile = active?.profile;
    if (!active || profile?.mode !== "linked") return { result: "cancelled" };
    const stored = active.accountKeyMaterial;
    if (!stored) {
      logError("The unlocked profile holds no key material to check the server's against");
      return { result: "unreachable" };
    }

    // Hold the session back until it's checked. A session that is never
    // attached is never used, and dies via its TTL.
    const session = new HeldSession();
    try {
      return await attachHeld({ active, profile, stored }, login, { session, epoch, password });
    } finally {
      session.release();
    }
  }

  async function attachHeld(
    target: AttachTarget,
    login: ServerLogin,
    attempt: AttachAttempt,
  ): Promise<AttachOutcome> {
    const info = await checkedLogin(target.profile, login, attempt);
    if (typeof info === "string") return { result: info };
    const checked = await checkedServerKeys(target, info, attempt);
    if (typeof checked === "string") return { result: checked };
    if (!stillUnlocked(attempt.epoch)) return { result: "cancelled" };

    const { profileId } = target.active.entry;
    const result = await adoptSession(profileId, info, checked, attempt);
    return result === "online" ? { result, profileId, info } : { result };
  }

  /** The login, once it is this vault's account and the vault is still unlocked. */
  async function checkedLogin(
    profile: LinkedProfile,
    login: ServerLogin,
    { session, epoch }: AttachAttempt,
  ): Promise<AccountLogin | ConnectResult> {
    let info: AccountLogin;
    try {
      info = await login(session.hold, profile.email, prompt);
    } catch (e) {
      return loginFailure(e);
    }
    if (!session.isHeld) return "unreachable";

    // The email now belongs to another account (e.g. re-registered after a
    // server reset). Its keys and data must never meet this vault's.
    if (info.userId !== profile.userId) {
      logError("The server account no longer matches this device's vault");
      return "rejected";
    }
    // Re-check: the vault may have been locked during the login.
    return stillUnlocked(epoch) ? info : "cancelled";
  }

  async function checkedServerKeys(
    { active, stored }: AttachTarget,
    info: AccountLogin,
    { epoch, password }: AttachAttempt,
  ): Promise<CheckedKeys | ConnectResult> {
    try {
      const cachedVaults = await active.vault.getVaults();
      return { cachedVaults, material: await checkedKeyMaterial(info, stored, password) };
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
    profileId: string,
    info: AccountLogin,
    { cachedVaults, material }: CheckedKeys,
    { session, epoch }: AttachAttempt,
  ): Promise<ConnectResult> {
    try {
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

  async function checkedKeyMaterial(
    info: AccountLogin,
    stored: AccountKeyMaterial,
    password?: string,
  ) {
    const accountKey = secretsStore.exportAccountKey();
    try {
      return await reconnectKeyMaterial(
        info,
        { accountKey, stored, expected: secretsStore.keptPasswordKeys },
        password,
      );
    } finally {
      wipe(accountKey);
    }
  }

  /**
   * Before the login: until the server has the reset, only the old password logs in. See
   * docs/architecture/auth.md (Recovery, linked profile).
   */
  async function finishPendingReset(email: string, opaquePassword: Uint8Array) {
    const active = storeRef.current.current();
    const sealed = active?.pendingRecovery ? await active.vault.getPendingRecovery() : null;
    if (!active || !sealed) return;
    let pending: PendingRecovery;
    try {
      pending = parsePendingRecovery(secretsStore.openPendingRecovery(sealed));
    } catch (e) {
      if (!secretsStore.isVaultUnlocked) throw e;
      logError("The password reset made on this device couldn't be read", e);
      await storeRef.current.clearPendingRecovery(active.entry.profileId);
      return;
    }
    try {
      await finishPendingRecovery(trpc, email, opaquePassword, pending);
    } catch (e) {
      if (!(e instanceof RecoveryFailedError)) throw e;
      logError("The server refused the password reset made on this device");
    }
    await storeRef.current.clearPendingRecovery(active.entry.profileId);
  }

  return { connect, connectWithDevice };
}

function loginFailure(e: unknown): ConnectResult {
  if (e instanceof OpaqueLoginFailedError || e instanceof DeviceLoginRejectedError)
    return "rejected";
  if (e instanceof SecondFactorCancelledError || e instanceof SecondFactorExpiredError)
    return "second_factor";
  if (e instanceof LoginThrottledError) return "throttled";
  return "unreachable";
}
