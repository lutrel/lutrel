import { type BiometricKeyMaterial, isPrfSupported, type SecretKey } from "@repo/crypto";
import {
  type AccountKeyMaterial,
  type MemberVault,
  pushOutputSchema,
  type RecoveryKeySchema,
  type RecoveryWrapSchema,
  type SealedPendingRecovery,
  type SealedVaultKit,
  syncOutputSchema,
} from "@repo/schema";
import {
  clearAutofillEntries,
  clearLoginBundle,
  createLock,
  type LocalProfile,
  logAutofillClearError,
  type ProfileEntry,
  type ProfileStore,
  secretsStore,
  type Vault,
} from "@repo/store";
import { logError } from "@repo/util";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { compareSignUpKit } from "../account/sign-up-kit";
import { verifyServerKeyring } from "../account/verify-server-keyring";
import { useLock } from "../hooks/use-lock";
import {
  backupReminderSnoozedKey,
  biometricDismissedKey,
  staleDeviceCredentialKey,
} from "../preferences/preference-keys";
import { RecordRepository } from "../records/record-repository";
import { resolveRecordConflict } from "../records/resolve-record-conflict";
import { SyncManager } from "../sync-manager";
import { biometricAuthenticator } from "../util/biometric-authenticator";
import { initDecryptWorker } from "../util/decrypt-record";
import { persistSession } from "../util/persist-session";
import { useTRPCClient } from "../util/trpc";
import {
  isEmailUnverified,
  isRetryLater,
  isServerAnswer,
  isServerError,
  isSignedOut,
  isThrottled,
  isUnauthorized,
  parseServerResponse,
} from "../util/trpc-errors";
import { useRevision } from "../util/use-revision";
import { reencryptForPush } from "../vaults/rekey";
import { runSharingTasks } from "../vaults/sharing";
import { usePreferences } from "./PreferencesProvider";
import { SessionContext } from "./SessionProvider";

/** The open profile (ADR 0001 D2, amended 2026-10-07): its database, sync and record access and
 * what it holds for an unlock. One at a time; switching closes the previous one. */
export type ActiveProfile = {
  entry: ProfileEntry;
  vault: Vault;
  syncManager: SyncManager;
  /** Local-first record reads and writes (ADR 0001 D1). */
  records: RecordRepository;
  /** The profile row in its database; null when it's missing or malformed. */
  profile: LocalProfile | null;
  /** The cached account key wrap: present once the profile can unlock without the server. */
  accountKeyMaterial: AccountKeyMaterial | null;
  biometricKeyMaterial: BiometricKeyMaterial | null;
  /** A linked profile's password reset done offline, still to reach the server. */
  pendingRecovery: boolean;
};

/** A new vault is stored and listed, but opening it failed: its password and recovery key work. */
export class StoredVaultNotOpenedError extends Error {
  constructor(cause: unknown) {
    super("The stored vault didn't open", { cause });
    this.name = "StoredVaultNotOpenedError";
  }
}

type StoreContextValue = {
  /** Every profile on this device, the most recently used first. */
  profiles: ProfileEntry[];
  /** False until the profile list was read and the last used profile opened. */
  loaded: boolean;
  /** The selected profile; null while the device holds none (or none is picked yet). */
  active: ActiveProfile | null;
  /** The active profile as of now, not of the caller's render: async flows that switch profiles
   * (sign in, create a vault) read it after the switch. */
  current: () => ActiveProfile | null;

  // The active profile's, for convenience. Null without one.
  vault: Vault | null;
  syncManager: SyncManager | null;
  records: RecordRepository | null;
  profile: LocalProfile | null;
  accountKeyMaterial: AccountKeyMaterial | null;
  biometricKeyMaterial: BiometricKeyMaterial | null;
  biometricDismissed: boolean;
  needsBiometricEnroll: boolean;
  /** `needsBiometricEnroll` of a profile just opened (the render's value is the previous one's). */
  needsBiometricEnrollFor: (profile: ActiveProfile) => boolean;
  setBiometricDismissed: (dismissed: boolean) => void;

  /** Only while locked: the keys in memory belong to the active profile (lock first, `useLock`).
   * Resolves the newly active profile. */
  selectProfile: (profileId: string) => Promise<ActiveProfile>;
  /** After an online login: the account's profile (same `userId`) or a new one, never another.
   * Locked only; stores nothing unless `verifyServerKeyring` passes (docs/architecture/auth.md). */
  openAccountProfile: (
    account: { userId: string; email: string },
    material: AccountKeyMaterial,
    vaults: readonly MemberVault[],
    recoveryWrap: RecoveryWrapSchema,
    accountKey: Uint8Array,
  ) => Promise<ActiveProfile>;
  /** Named, so a background write (a rekey) lands where it was made for even after a switch.
   * Atomic; `vaults` null keeps the stored list, a login's `recoveryWrap` ends pending recovery
   * and a pending link. `secretKey` (a proven one, ADR 0008 D4 rule 1) goes in the same transaction
   * where the profile database keeps it, else into the platform's store first. */
  saveAccount: (
    profileId: string,
    material: AccountKeyMaterial,
    vaults: readonly MemberVault[] | null,
    options?: {
      profile?: LocalProfile;
      recoveryWrap?: RecoveryWrapSchema;
      secretKey?: SecretKey | null;
    },
  ) => Promise<void>;
  /** Both account key wraps of a `local` profile, atomically (local recovery, ADR 0001 D10). */
  saveLocalKeyMaterial: (
    profileId: string,
    material: AccountKeyMaterial,
    recovery: RecoveryKeySchema,
  ) => Promise<void>;
  /** A `linked` profile's password reset while offline (ADR 0001 D10 amended): the new wraps and
   * the pending server recovery, atomically. */
  saveLinkedRecovery: (
    profileId: string,
    material: AccountKeyMaterial,
    recoveryWrap: RecoveryWrapSchema,
    pending: SealedPendingRecovery,
  ) => Promise<void>;
  /** The server took a profile's pending recovery (or refused it for good). */
  clearPendingRecovery: (profileId: string) => Promise<void>;
  /** A `local` profile (ADR 0001 D2) next to the others, made active; locked only. `demo` marks a
   * demo vault (never linked). Throws `StoredVaultNotOpenedError` when it is stored all the same. */
  createLocalVault: (
    material: AccountKeyMaterial,
    recovery: RecoveryKeySchema,
    vaults: readonly MemberVault[],
    profile: Extract<LocalProfile, { mode: "local" }>,
    name?: string,
    demo?: boolean,
    vaultKit?: SealedVaultKit,
  ) => Promise<void>;
  /** Changes of a profile not yet on the server (what removing it would lose); opens it briefly
   * when it isn't the active one. */
  countPendingChanges: (profileId: string) => Promise<number>;
  /** Its database, persisted login and biometric enrollment; `account/remove-profile` locks first.
   * Removing the active profile activates the next most recently used one. */
  removeProfile: (profileId: string) => Promise<void>;
  /** Remove every profile (see `removeProfile`). Locked only. */
  removeAllProfiles: () => Promise<void>;
  /** Record an export of a profile's data now (resets its backup reminder, ADR 0001 D12). */
  markExported: (profileId: string) => Promise<void>;
  /** The profile's stored secret key (ADR 0008 D4), the caller wipes it. */
  loadSecretKey: (profileId: string) => Promise<SecretKey | null>;
  /** Only after a proof (ADR 0008 D4, rule 1, `storeProvenSecretKey`); `null` deletes it. */
  saveSecretKey: (profileId: string, secretKey: SecretKey | null) => Promise<void>;
  /** Store the active profile's biometric enrollment (web, WebAuthn PRF). */
  saveBiometricKeyMaterial: (material: BiometricKeyMaterial) => Promise<void>;
  /** What unlocks a profile (default: the active one) without the password: biometric enrollment,
   * persisted login, autofill entries. Keeps its data. `keepSession` leaves the persisted login. */
  forgetQuickUnlock: (profileId?: string, options?: { keepSession?: boolean }) => Promise<void>;
  /** Signed out from elsewhere: lock, drop the persisted mobile login and autofill entries, then
   * `onSignedOut`. Sync handles it itself (docs/architecture/auth.md, Session modes). */
  signedOut: () => Promise<void>;
};

const StoreContext = createContext<StoreContextValue | null>(null);

/** A vault whose wrap doesn't open is skipped (its records stay hidden); a broken personal vault
 * throws and keeps the keys loaded before (see docs/architecture/auth.md). */
function loadChangedVaultKeys(vaults: readonly MemberVault[]) {
  if (!secretsStore.isVaultUnlocked) return;
  const skipped = secretsStore.loadVaultKeys(vaults);
  if (skipped.length > 0)
    logError(`Vault keys that don't open were skipped: ${skipped.join(", ")}`);
  initDecryptWorker();
}

/** `loadChangedVaultKeys` for a list already stored: a failure is only logged. */
export function reloadVaultKeys(vaults: readonly MemberVault[]) {
  try {
    loadChangedVaultKeys(vaults);
  } catch (e) {
    logError("Vault keys could not be loaded", e);
  }
}

export function useStore(): StoreContextValue {
  const store = useContext(StoreContext);
  if (store === null) throw new Error("Store could not be loaded");

  return store;
}

/** The active profile, for code that only runs with one (an unlocked vault). */
export function requireActive(store: Pick<StoreContextValue, "current">): ActiveProfile {
  const active = store.current();
  if (!active) throw new Error("No profile is open");
  return active;
}

/** A linked profile's enrollment whose credential the server doesn't hold (made while local, or a
 * desktop Touch ID one from before its device login) can't log in after a biometric unlock: offered again. */
function biometricComplete({ profile, biometricKeyMaterial }: ActiveProfile) {
  if (!biometricKeyMaterial) return false;
  return profile?.mode !== "linked" || biometricKeyMaterial.biometricDeviceLogin !== undefined;
}

/** A linked profile's enrollment registers its credential with the server: it needs server
 * auth, attached or reachable with the OPAQUE password in memory. */
export function canEnrollBiometric(profile: LocalProfile | null): boolean {
  return (
    profile?.mode === "local" || secretsStore.hasServerSession || secretsStore.hasOpaquePassword
  );
}

function forgetBiometric(profileId: string) {
  return biometricAuthenticator()
    .forget(profileId)
    .catch((e: unknown) => logError("Removing the biometric unlock failed", e));
}

function assertLocked() {
  if (secretsStore.isVaultUnlocked) throw new Error("Lock the vault before switching profiles");
}

type StoreProviderProps = {
  profiles: ProfileStore;
  /** Mobile passes its foreground state: the OS suspends sockets and timers in the background, so
   * the stream is rebuilt, not left to rot (docs/architecture/vaults-and-sync.md, Live updates). */
  syncEnabled?: boolean;
  /** After the vault locked because another device signed this one out (or the password changed
   * elsewhere): tell the user, reload on web. */
  onSignedOut?: () => void;
  /** Web: WebAuthn PRF. Until it resolves `true`, no enrollment is offered and no OPAQUE password
   * is kept for one. */
  biometricSupport?: () => Promise<boolean>;
  children: ReactNode;
};

/** The open profile, readable as of now (`current`) as well as of this render. */
function useActiveProfile() {
  const [active, setActiveState] = useState<ActiveProfile | null>(null);
  const activeRef = useRef<ActiveProfile | null>(null);
  const setActive = useCallback((next: ActiveProfile | null) => {
    activeRef.current = next;
    setActiveState(next);
  }, []);
  const current = useCallback(() => activeRef.current, []);
  return { active, activeRef, setActive, current };
}

type ActiveRef = ReturnType<typeof useActiveProfile>["activeRef"];

/** This render's value, for callbacks that outlive the render. */
function useLatest<T>(value: T) {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

function useBiometricEnrollment(
  active: ActiveProfile | null,
  activeRef: ActiveRef,
  biometricSupport: () => Promise<boolean>,
  preferences: ReturnType<typeof usePreferences>,
) {
  // Bumped to re-read the (synchronous) preferences after a write.
  const { bump: bumpPreferences } = useRevision();
  const [biometricSupported, setBiometricSupported] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void biometricSupport().then((supported) => {
      if (!cancelled) setBiometricSupported(supported);
    });
    return () => {
      cancelled = true;
    };
  }, [biometricSupport]);

  const isDismissed = (profile: ActiveProfile) =>
    Number(preferences.get(biometricDismissedKey(profile.entry.profileId))) === 1;
  const needsBiometricEnrollFor = (profile: ActiveProfile) =>
    biometricSupported && !isDismissed(profile) && !biometricComplete(profile);

  function setBiometricDismissed(dismissed: boolean) {
    const profile = activeRef.current;
    if (!profile) return;
    const key = biometricDismissedKey(profile.entry.profileId);
    if (dismissed) preferences.set(key, "1");
    else preferences.remove(key);
    bumpPreferences();
  }

  return {
    biometricDismissed: active !== null && isDismissed(active),
    needsBiometricEnroll: active !== null && needsBiometricEnrollFor(active),
    needsBiometricEnrollFor,
    setBiometricDismissed,
  };
}

/** Lock (keys wiped first), forget the persisted mobile login and autofill entries,
 * then tell the app. */
function useSignedOut(activeRef: ActiveRef, onSignedOut: (() => void) | undefined) {
  const lockRef = useLatest(useLock());
  const onSignedOutRef = useLatest(onSignedOut);
  return useCallback(async () => {
    const profileId = activeRef.current?.entry.profileId;
    lockRef.current();
    if (profileId) {
      await clearLoginBundle(profileId).catch(() => undefined);
      await clearAutofillEntries(profileId).catch(logAutofillClearError);
    }
    onSignedOutRef.current?.();
  }, [activeRef, lockRef, onSignedOutRef]);
}

/** Opens what a profile's database holds for an unlock, with its sync and record access. */
function useProfileLoader(activeRef: ActiveRef, signedOut: () => Promise<void>) {
  const { detachServer } = useContext(SessionContext);
  const trpc = useTRPCClient();
  // Session refused: expired goes offline (not locked), signed out elsewhere locks like a sign-out.
  // See Session modes in docs/architecture/auth.md.
  const detachRef = useLatest(detachServer);
  const trpcRef = useLatest(trpc);

  /** The sync and record access of one profile's vault. */
  const bind = useCallback(
    (vault: Vault) => {
      function onUnauthorized(e: unknown) {
        if (isSignedOut(e)) {
          void signedOut();
          return;
        }
        detachRef.current();
        const profileId = activeRef.current?.entry.profileId;
        if (profileId) void persistSession(profileId);
      }

      // Fails fast offline. Only the session it was signed with detaches: a late answer to an old
      // one (a password change revokes all, then logs in again) must not detach its successor.
      async function request<T>(send: () => Promise<T>): Promise<T> {
        if (typeof navigator !== "undefined" && navigator.onLine === false)
          throw new Error("offline");
        const sessionId = secretsStore.sessionId;
        try {
          return await send();
        } catch (e) {
          if (isUnauthorized(e) && secretsStore.sessionId === sessionId) onUnauthorized(e);
          throw e;
        }
      }

      const syncManager = new SyncManager(vault, {
        pull: async (cursors) =>
          parseServerResponse(
            syncOutputSchema,
            await request(() => trpcRef.current.record.sync.query({ cursors })),
          ),
        push: async (changes) =>
          parseServerResponse(
            pushOutputSchema,
            await request(() => trpcRef.current.record.push.mutate({ changes })),
          ).results,
        // Only a 4xx about the batch itself is split down to the bad record; any other failure
        // stops the round (docs/architecture/vaults-and-sync.md, Vaults and sync).
        stopsRound: (e) =>
          !isServerAnswer(e) ||
          isUnauthorized(e) ||
          isEmailUnverified(e) ||
          isRetryLater(e) ||
          isThrottled(e) ||
          isServerError(e),
        isOffline: (e) => !isServerAnswer(e),
        isPaused: isEmailUnverified,
        // Throws, so a pulled list whose personal vault doesn't open is never stored.
        onVaultsChanged: loadChangedVaultKeys,
        resolveConflict: resolveRecordConflict,
        // Changes under a rotated-out vault key, and the records of a rotation this device started.
        prepareOutbox: () => reencryptForPush(vault),
        // Keys sealed to this user after a rotation, rotations due after a member left
        // (ADR 0001 D7). Through `request`: offline fails fast, a rejected session detaches.
        onSharingTasks: (tasks) =>
          request(() => runSharingTasks({ vault, trpc: trpcRef.current, reloadVaultKeys }, tasks)),
      });
      const records = new RecordRepository(vault, () => syncManager.requestSync());
      return { syncManager, records };
    },
    [signedOut, detachRef, activeRef, trpcRef],
  );

  /** Read what the profile's database holds for an unlock. */
  return useCallback(
    async (entry: ProfileEntry, vault: Vault): Promise<ActiveProfile> => {
      const [profile, accountKeyMaterial, biometricKeyMaterial, pendingRecovery] =
        await Promise.all([
          vault.getProfile(),
          vault.getAccountKeyMaterial(),
          vault.getBiometricKeyMaterial(),
          vault.getPendingRecovery(),
        ]);
      return {
        entry,
        vault,
        ...bind(vault),
        profile,
        accountKeyMaterial,
        biometricKeyMaterial,
        pendingRecovery: pendingRecovery !== null,
      };
    },
    [bind],
  );
}

/** The profile list, and making one the active one. */
function useProfileSwitching(
  profiles: ProfileStore,
  { activeRef, setActive }: Pick<ReturnType<typeof useActiveProfile>, "activeRef" | "setActive">,
  load: (entry: ProfileEntry, vault: Vault) => Promise<ActiveProfile>,
) {
  const [entries, setEntries] = useState<ProfileEntry[]>([]);
  const [loaded, setLoaded] = useState(false);
  // Opening, adding and removing profiles run one at a time: two at once could
  // each close "the" active profile and leave the other's database open.
  const switchLock = useRef(createLock()).current;

  /** Stop the active profile's sync (waiting for a running round) and close its database. */
  const deactivate = useCallback(async () => {
    const previous = activeRef.current;
    if (!previous) return;
    setActive(null);
    await previous.syncManager.dispose();
    await profiles.close(previous.entry.profileId);
  }, [profiles, setActive, activeRef]);

  const refreshEntries = useCallback(async () => {
    const list = await profiles.list();
    setEntries(list);
    return list;
  }, [profiles]);

  /** Make a profile the active one. Only under `switchLock`. */
  const activate = useCallback(
    async (profileId: string, vault?: Vault): Promise<ActiveProfile> => {
      const previous = activeRef.current;
      if (previous?.entry.profileId !== profileId) await deactivate();
      const opened = vault ?? (await profiles.open(profileId));
      const entry = (await refreshEntries()).find((p) => p.profileId === profileId);
      if (!entry) throw new Error(`No profile ${profileId} on this device`);
      const next = await load(entry, opened);
      // Reopened (same profile): its previous sync gives way to the new one.
      if (previous?.entry.profileId === profileId) await previous.syncManager.dispose();
      setActive(next);
      return next;
    },
    [deactivate, profiles, refreshEntries, load, setActive, activeRef],
  );

  // On launch: list the profiles and open the last used one, so the unlock
  // screen offers it.
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        await switchLock(async () => {
          const [last] = await refreshEntries();
          if (last && live && !activeRef.current) await activate(last.profileId);
        });
      } catch (e) {
        logError("Loading the profiles on this device failed", e);
      } finally {
        if (live) setLoaded(true);
      }
    })();
    return () => {
      live = false;
    };
  }, [refreshEntries, activate, switchLock, activeRef]);

  return { entries, loaded, switchLock, deactivate, refreshEntries, activate };
}

/** The active profile's sync while online, with the live record stream. */
function useLiveSync(
  syncManager: SyncManager | null,
  syncEnabled: boolean,
  signedOut: () => Promise<void>,
) {
  const { mode, networkOffline } = useContext(SessionContext);
  const trpc = useTRPCClient();
  // Only `online`, not right after the OPAQUE login: a sync before the unlock opened the account's
  // profile would write into another (docs/architecture/vaults-and-sync.md, Live updates).
  const online = mode === "online";
  useEffect(() => {
    if (!syncManager || !online || networkOffline || !syncEnabled) return;
    syncManager.setEnabled(true);

    const onOnline = () => void syncManager.sync();
    if (typeof window !== "undefined" && typeof window.addEventListener === "function")
      window.addEventListener("online", onOnline);

    let retryDelay = 5_000;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let currentSubscription: { unsubscribe: () => void } | null = null;
    let disposed = false;

    let resubscribing = false;
    let unverified = false;
    const stopWatchingVerified = syncManager.onStatusChange((status) => {
      if (!unverified || status.paused || status.phase !== "idle") return;
      unverified = false;
      subscribe();
    });
    function subscribe() {
      // Only this stream's session: a stale event must not sign out its successor.
      const sessionId = secretsStore.sessionId;
      let gotSignedOut = false;
      const signedOutHere = () => {
        gotSignedOut = true;
        if (secretsStore.sessionId === sessionId) void signedOut();
      };
      const retry = () => {
        const delay = retryDelay;
        retryDelay = Math.min(retryDelay * 2, 60_000);
        resubscribing = true;
        retryTimer = setTimeout(subscribe, delay);
      };
      currentSubscription = trpc.record.onRecordChange.subscribe(undefined, {
        onData: (event) => {
          if (event.data.type === "signedOut") {
            signedOutHere();
            return;
          }
          // Back after a dropped stream: catch up on what changed meanwhile.
          if (event.data.type === "connected" && resubscribing) {
            resubscribing = false;
            void syncManager?.sync();
          }
          if (event.data.type === "changed") {
            // Only a real event proves the stream works. Resetting on "connected"
            // too would pin a server that accepts-then-drops at a flat 5s loop.
            retryDelay = 5_000;
            void syncManager?.sync();
          }
        },
        onError: (e) => {
          currentSubscription = null;
          if (disposed) return;
          if (isSignedOut(e)) {
            signedOutHere();
            return;
          }
          // Until the email is verified; the sync that goes through after it resubscribes.
          if (isEmailUnverified(e)) {
            unverified = true;
            return;
          }
          retry();
        },
        // The server ends a stream whose session ended (logout, expiry, password
        // change); a new session's stream picks up from there.
        onComplete: () => {
          currentSubscription = null;
          if (disposed || gotSignedOut) return;
          retry();
        },
      });
    }

    subscribe();

    void syncManager.sync();
    syncManager.startPeriodicSync(5 * 60_000);

    return () => {
      disposed = true;
      stopWatchingVerified();
      currentSubscription?.unsubscribe();
      if (retryTimer) clearTimeout(retryTimer);
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function")
        window.removeEventListener("online", onOnline);
      syncManager.stopPeriodicSync();
      syncManager.setEnabled(false);
    };
  }, [online, networkOffline, syncEnabled, syncManager, trpc, signedOut]);
}

function entryWithProfile(entry: ProfileEntry, profile: LocalProfile | undefined): ProfileEntry {
  if (!profile) return entry;
  const { mode, email, userId } = profile;
  return { ...entry, mode, email, userId } as ProfileEntry;
}

/** The active profile's parts, null without one. */
function activeParts(active: ActiveProfile | null) {
  if (!active)
    return {
      vault: null,
      syncManager: null,
      records: null,
      profile: null,
      accountKeyMaterial: null,
      biometricKeyMaterial: null,
    };
  const { vault, syncManager, records, profile, accountKeyMaterial, biometricKeyMaterial } = active;
  return { vault, syncManager, records, profile, accountKeyMaterial, biometricKeyMaterial };
}

export function StoreProvider({
  profiles,
  syncEnabled = true,
  onSignedOut,
  biometricSupport = isPrfSupported,
  children,
}: StoreProviderProps) {
  const preferences = usePreferences();
  const { active, activeRef, setActive, current } = useActiveProfile();
  const biometric = useBiometricEnrollment(active, activeRef, biometricSupport, preferences);
  const signedOut = useSignedOut(activeRef, onSignedOut);
  const load = useProfileLoader(activeRef, signedOut);
  const { entries, loaded, switchLock, deactivate, refreshEntries, activate } = useProfileSwitching(
    profiles,
    { activeRef, setActive },
    load,
  );
  const parts = activeParts(active);
  useLiveSync(parts.syncManager, syncEnabled, signedOut);

  async function selectProfile(profileId: string) {
    return await switchLock(async () => {
      const previous = activeRef.current;
      if (previous?.entry.profileId === profileId) return previous;
      assertLocked();
      return await activate(profileId);
    });
  }

  async function openAccountProfile(
    account: { userId: string; email: string },
    material: AccountKeyMaterial,
    vaults: readonly MemberVault[],
    recoveryWrap: RecoveryWrapSchema,
    accountKey: Uint8Array,
  ) {
    return await switchLock(() => openAccount(account, material, vaults, recoveryWrap, accountKey));
  }

  async function openAccount(
    account: { userId: string; email: string },
    material: AccountKeyMaterial,
    vaults: readonly MemberVault[],
    recoveryWrap: RecoveryWrapSchema,
    accountKey: Uint8Array,
  ) {
    assertLocked();
    const existing = await profiles.findByUserId(account.userId);
    if (existing) {
      verifyServerKeyring(
        accountKey,
        { userKeyPair: material.userKeyPair, vaultKeys: vaults },
        await profiles.withVault(existing.profileId, (v) => v.getVaults()),
      );
      const opened = await activate(existing.profileId);
      const profile: LocalProfile = {
        profileId: existing.profileId,
        mode: "linked",
        email: account.email,
        userId: account.userId,
      };
      const changed = opened.profile?.email !== account.email || opened.profile.mode !== "linked";
      await saveAccount(existing.profileId, material, vaults, {
        profile: changed ? profile : undefined,
        recoveryWrap,
      });
      return requireActive({ current });
    }

    verifyServerKeyring(accountKey, { userKeyPair: material.userKeyPair, vaultKeys: vaults });
    const profile: LocalProfile = {
      profileId: crypto.randomUUID(),
      mode: "linked",
      email: account.email,
      userId: account.userId,
    };
    const { vault } = await profiles.create(profile, (v) =>
      v.setAccountKeyMaterial(material, vaults, { profile, recoveryWrap }),
    );
    compareSignUpKit(preferences, account.email, recoveryWrap);
    return await activate(profile.profileId, vault);
  }

  async function saveAccount(
    profileId: string,
    material: AccountKeyMaterial,
    vaults: readonly MemberVault[] | null,
    {
      profile: nextProfile,
      recoveryWrap,
      secretKey,
    }: {
      profile?: LocalProfile;
      recoveryWrap?: RecoveryWrapSchema;
      secretKey?: SecretKey | null;
    } = {},
  ) {
    if (nextProfile && nextProfile.profileId !== profileId)
      throw new Error("A profile can't take another profile's row");
    await profiles.setAccountKeyMaterial(profileId, material, vaults, {
      profile: nextProfile,
      recoveryWrap,
      secretKey,
    });
    if (nextProfile) {
      await profiles.update(nextProfile);
      await refreshEntries();
    }
    const open = activeRef.current;
    if (open?.entry.profileId !== profileId) return;
    const profile = nextProfile ?? open.profile;
    if (recoveryWrap) compareSignUpKit(preferences, profile?.email, recoveryWrap);
    setActive({
      ...open,
      entry: entryWithProfile(open.entry, nextProfile),
      accountKeyMaterial: material,
      profile,
      pendingRecovery: recoveryWrap === undefined && open.pendingRecovery,
    });
  }

  async function saveLocalKeyMaterial(
    profileId: string,
    material: AccountKeyMaterial,
    recovery: RecoveryKeySchema,
  ) {
    await profiles.withVault(profileId, (vault) => vault.setLocalKeyMaterial(material, recovery));
    const open = activeRef.current;
    if (open?.entry.profileId === profileId) setActive({ ...open, accountKeyMaterial: material });
  }

  async function saveLinkedRecovery(
    profileId: string,
    material: AccountKeyMaterial,
    recoveryWrap: RecoveryWrapSchema,
    pending: SealedPendingRecovery,
  ) {
    await profiles.withVault(profileId, (vault) =>
      vault.setLinkedRecovery(material, recoveryWrap, pending),
    );
    const open = activeRef.current;
    if (open?.entry.profileId === profileId)
      setActive({ ...open, accountKeyMaterial: material, pendingRecovery: true });
  }

  async function clearPendingRecovery(profileId: string) {
    await profiles.withVault(profileId, (vault) => vault.clearPendingRecovery());
    const open = activeRef.current;
    if (open?.entry.profileId === profileId) setActive({ ...open, pendingRecovery: false });
  }

  async function createLocalVault(
    material: AccountKeyMaterial,
    recovery: RecoveryKeySchema,
    vaults: readonly MemberVault[],
    nextProfile: Extract<LocalProfile, { mode: "local" }>,
    name?: string,
    demo = false,
    vaultKit?: SealedVaultKit,
  ) {
    await switchLock(async () => {
      assertLocked();
      const { vault } = await profiles.create(
        nextProfile,
        (v) => v.createLocalVault(material, recovery, vaults, nextProfile, vaultKit),
        { name, demo },
      );
      try {
        await activate(nextProfile.profileId, vault);
      } catch (e) {
        throw new StoredVaultNotOpenedError(e);
      }
    });
  }

  async function countPendingChanges(profileId: string) {
    const open = activeRef.current;
    if (open?.entry.profileId === profileId) return await open.vault.countPendingChanges();
    return await profiles.withVault(profileId, (vault) => vault.countPendingChanges());
  }

  async function removeProfile(profileId: string) {
    await switchLock(async () => {
      const wasActive = activeRef.current?.entry.profileId === profileId;
      if (wasActive) {
        assertLocked();
        await deactivate();
      }
      await profiles.remove(profileId);
      forgetProfilePreferences(profileId);
      await forgetBiometric(profileId);
      const [next] = await refreshEntries();
      if (wasActive && next) await activate(next.profileId);
    });
  }

  function forgetProfilePreferences(profileId: string) {
    preferences.remove(biometricDismissedKey(profileId));
    preferences.remove(backupReminderSnoozedKey(profileId));
    preferences.remove(staleDeviceCredentialKey(profileId));
  }

  async function removeAllProfiles() {
    await switchLock(async () => {
      assertLocked();
      await deactivate();
      const removed = await profiles.removeAll();
      for (const { profileId } of removed) {
        forgetProfilePreferences(profileId);
        await forgetBiometric(profileId);
      }
      await refreshEntries();
    });
  }

  async function markExported(profileId: string) {
    await profiles.markExported(profileId);
    const entries = await refreshEntries();
    const open = activeRef.current;
    const entry = entries.find((p) => p.profileId === profileId);
    if (entry && open?.entry.profileId === profileId) setActive({ ...open, entry });
  }

  async function saveBiometricKeyMaterial(material: BiometricKeyMaterial) {
    const target = requireActive({ current });
    await target.vault.setBiometricKeyMaterial(material);
    if (activeRef.current?.vault === target.vault)
      setActive({ ...activeRef.current, biometricKeyMaterial: material });
  }

  async function forgetQuickUnlock(
    profileId = activeRef.current?.entry.profileId,
    { keepSession = false } = {},
  ) {
    if (!profileId) return;
    const open = activeRef.current;
    if (open?.entry.profileId === profileId) {
      await open.vault.clearBiometricKeyMaterial();
      setActive({ ...open, biometricKeyMaterial: null });
    } else {
      await profiles.withVault(profileId, (vault) => vault.clearBiometricKeyMaterial());
    }
    await forgetBiometric(profileId);
    if (!keepSession) await clearLoginBundle(profileId);
    await clearAutofillEntries(profileId).catch(logAutofillClearError);
  }

  const value: StoreContextValue = {
    profiles: entries,
    loaded,
    active,
    current,
    ...parts,
    ...biometric,

    selectProfile,
    openAccountProfile,
    saveAccount,
    saveLocalKeyMaterial,
    saveLinkedRecovery,
    clearPendingRecovery,
    createLocalVault,
    countPendingChanges,
    removeProfile,
    removeAllProfiles,
    markExported,
    loadSecretKey: (profileId) => profiles.loadSecretKey(profileId),
    saveSecretKey: (profileId, secretKey) => profiles.saveSecretKey(profileId, secretKey),
    saveBiometricKeyMaterial,
    forgetQuickUnlock,
    signedOut,
  };

  return <StoreContext value={value}>{children}</StoreContext>;
}
