import {
  ClientProvider,
  deviceNameFromUserAgent,
  endServerSession,
  hasDeviceLogin,
  PreferencesProvider,
  profileLabel,
  RecordsProvider,
  requireActive,
  SessionContext,
  SessionProvider,
  StoreProvider,
  signInToAccount,
  startDeviceLogin,
  useAutoReconnect,
  useConnectServer,
  useLinkDeviceCredential,
  useLock,
  useLogin,
  useRecordsContext,
  useStore,
  useSyncStatus,
  useTRPCClient,
  useUnlock,
  vaultLookups,
} from "@repo/client";
import {
  type BiometricKeyMaterial,
  unwrapAccountKeyWithPrf,
  wipe,
  wrapAccountKeyWithPrf,
} from "@repo/crypto";
import { ProfileStore, secretsStore } from "@repo/store";
import { createWebDriver } from "@repo/store/drivers/web";
import { logError, toBase64 } from "@repo/util";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { preferences } from "../shared/preferences";
import type { UnlockedState } from "../shared/protocol";
import { passwordWrapChanged, type SeenWrap } from "./biometric";
import { clearClipboard } from "./clipboard";
import { createDeviceLogins } from "./device-login";
import { isFirstSyncPending } from "./first-sync";
import type { HostDeps } from "./host-api";
import { createUnlockedReporter, trackServerSession } from "./unlocked-report";

const DEVICE_NAME = `${deviceNameFromUserAgent(navigator.userAgent)} (extension)`;

function exportUnlocked(profileId: string | undefined): UnlockedState | null {
  if (!profileId || !secretsStore.isVaultUnlocked) return null;
  return { profileId, bundle: secretsStore.exportPersistableBundle() };
}

type BridgeProps = {
  onDeps: (deps: HostDeps) => void;
  onUnlockedChange: (unlocked: UnlockedState | null, seq: number) => void;
};

/** The client hooks behind `HostDeps`; renders nothing. */
function HostBridge({ onDeps, onUnlockedChange }: BridgeProps) {
  const store = useStore();
  const session = useContext(SessionContext);
  const { unlock, unlockLocal, unlockByEmail, unlockError } = useUnlock();
  const { loginUser, loginError } = useLogin();
  const lock = useLock();
  const trpc = useTRPCClient();
  const records = useRecordsContext();
  const sync = useSyncStatus();
  const { connectWithDevice } = useConnectServer();
  useAutoReconnect();
  // A password session renews the credential's device logins (SESSION_MAX_AGE_MS since then).
  useLinkDeviceCredential();

  const latest = useRef({
    store,
    session,
    unlock,
    unlockLocal,
    unlockByEmail,
    unlockError,
    records,
    sync,
  });
  latest.current = {
    store,
    session,
    unlock,
    unlockLocal,
    unlockByEmail,
    unlockError,
    records,
    sync,
  };
  const login = useRef({ loginUser, loginError, lock, trpc, connectWithDevice });
  login.current = { loginUser, loginError, lock, trpc, connectWithDevice };
  const [deviceLogins] = useState(() =>
    createDeviceLogins({
      start: (credentialId) => startDeviceLogin(login.current.trpc, credentialId),
      connect: (serverLogin) => login.current.connectWithDevice(serverLogin),
      forget: (profileId) =>
        latest.current.store.forgetQuickUnlock(profileId, { keepSession: true }),
    }),
  );

  // Resolved after each commit: the hooks' state (unlocked, errors) is read once React has it.
  const [, setRevision] = useState(0);
  const waiters = useRef<{ ready: () => boolean; resolve: () => void }[]>([]);
  useEffect(() => {
    waiters.current = waiters.current.filter((waiter) => {
      if (!waiter.ready()) return true;
      waiter.resolve();
      return false;
    });
  });
  function when(ready: () => boolean, forceRender: boolean): Promise<void> {
    if (!forceRender && ready()) return Promise.resolve();
    return new Promise((resolve) => {
      waiters.current.push({ ready, resolve });
      if (forceRender) setRevision((n) => n + 1);
    });
  }

  // Re-renders this bridge when the server session is swapped without a mode change.
  useContext(ServerSessionRevision);
  const onUnlockedChangeRef = useRef(onUnlockedChange);
  onUnlockedChangeRef.current = onUnlockedChange;
  const reportSeq = useRef(0);
  const [reportUnlocked] = useState(() =>
    createUnlockedReporter(exportUnlocked, (state) => {
      reportSeq.current += 1;
      onUnlockedChangeRef.current(state, reportSeq.current);
    }),
  );
  const snapshot = {
    unlocked: session.vaultUnlocked,
    profileId: store.current()?.entry.profileId,
    serverSessionId: secretsStore.sessionId,
  };
  // A new or dropped server session changes what a restart restores; a lock (here or signed out
  // elsewhere) drops it.
  useEffect(() => reportUnlocked(snapshot));

  const seenWrap = useRef<SeenWrap | null>(null);
  const wrap = store.accountKeyMaterial?.encryptedAccountKey;
  const profileId = store.active?.entry.profileId;
  useEffect(() => {
    const now = profileId && wrap ? { profileId, wrap } : null;
    const changed = passwordWrapChanged(seenWrap.current, now);
    seenWrap.current = now;
    if (!changed || !now || !store.biometricKeyMaterial) return;
    store.forgetQuickUnlock(now.profileId, { keepSession: true }).catch((e: unknown) => {
      logError("Dropping the biometric unlock after a password change failed", e);
    });
  });

  const onDepsRef = useRef(onDeps);
  useEffect(() => {
    onDepsRef.current({
      ready: () => when(() => latest.current.store.loaded, false),
      settled: () => when(() => true, true),
      status: () => {
        const { store, session } = latest.current;
        return {
          unlocked: session.vaultUnlocked,
          mode: session.mode,
          activeProfileId: store.current()?.entry.profileId ?? null,
          ...(store.biometricKeyMaterial && { biometric: true as const }),
          ...(hasDeviceLogin(store.biometricKeyMaterial) && { biometricLogin: true as const }),
          profiles: store.profiles.map((entry) => ({
            profileId: entry.profileId,
            mode: entry.mode,
            email: entry.email,
            label: profileLabel(entry),
          })),
        };
      },
      exportUnlocked: () => exportUnlocked(latest.current.store.current()?.entry.profileId),
      signIn: (email, password, prompt) => {
        const { store, unlockByEmail, unlock } = latest.current;
        return signInToAccount(
          { profiles: store.profiles, unlockByEmail, loginUser: login.current.loginUser, unlock },
          email,
          password,
          prompt,
        );
      },
      unlock: async (profileId, password, prompt) => {
        await latest.current.store.selectProfile(profileId);
        return await latest.current.unlockLocal(password, prompt);
      },
      failure: () => ({
        loginError: login.current.loginError,
        unlockError: latest.current.unlockError,
      }),
      restore: async ({ profileId, bundle }) => {
        const { store, session } = latest.current;
        const { profile, accountKeyMaterial, vault } = await store.selectProfile(profileId);
        if (!profile || !accountKeyMaterial) return false;
        try {
          // An expired or revoked session is handled by the first sync (detached / signed out).
          session.restoreLogin(
            profile.mode,
            bundle,
            await vault.getVaults(),
            accountKeyMaterial.userKeyPair,
          );
          return true;
        } catch (e) {
          logError("Restoring the unlocked vault failed", e);
          session.lock();
          return false;
        }
      },
      lock: async () => {
        deviceLogins.drop();
        // Its keys go with the lock: nothing could use the session after it.
        if (secretsStore.hasServerSession) await endServerSession(login.current.trpc);
        login.current.lock();
      },
      reportSeq: () => reportSeq.current,
      records: async () => {
        // Right after an unlock the records are still being decrypted.
        await when(
          () => !latest.current.session.vaultUnlocked || latest.current.records.ready,
          false,
        );
        return latest.current.records.records;
      },
      syncing: async () => {
        const { session, sync, store } = latest.current;
        if (!session.vaultUnlocked || !store.vault) return false;
        return isFirstSyncPending({
          mode: session.mode,
          status: sync,
          cursors: await store.vault.getSyncCursors(),
        });
      },
      clearClipboard: () => {
        if (!clearClipboard()) logError("Clearing the clipboard failed");
      },
      canWrite: (vaultId) => vaultLookups(latest.current.records.vaults).canWrite(vaultId),
      createRecord: async (data) => {
        const { store, records } = latest.current;
        const created = await requireActive(store).records.create(data);
        await records.refreshRecord(created.recordId);
      },
      updateRecord: async (record, data) => {
        const { store, records } = latest.current;
        const updated = await requireActive(store).records.update(record, data);
        await records.refreshRecord(updated.recordId);
      },
      biometricPrompt: async (profileId) => {
        deviceLogins.drop();
        const { profile, biometricKeyMaterial } =
          await latest.current.store.selectProfile(profileId);
        if (!biometricKeyMaterial) return null;
        const { credentialId, prfSalt } = biometricKeyMaterial;
        const challenge =
          profile?.mode === "linked" && hasDeviceLogin(biometricKeyMaterial)
            ? await deviceLogins.begin(profileId, credentialId)
            : undefined;
        return { credentialId, prfSalt, ...(challenge && { challenge: toBase64(challenge) }) };
      },
      biometricUnlock: async (profileId, prfOutput, { assertion, prompt }) => {
        const { store, session } = latest.current;
        const { profile, accountKeyMaterial, biometricKeyMaterial, vault } =
          await store.selectProfile(profileId);
        if (!profile || !accountKeyMaterial || !biometricKeyMaterial) {
          wipe(prfOutput);
          deviceLogins.drop();
          return { opened: false };
        }
        let accountKey: Uint8Array;
        try {
          accountKey = await unwrapAccountKeyWithPrf(biometricKeyMaterial, prfOutput);
        } catch (e) {
          deviceLogins.drop();
          throw e;
        }
        try {
          // Offline until the device login (if any) attaches a session: see device-login.ts.
          session.unlockWithAccountKey(
            profile.mode,
            accountKey,
            await vault.getVaults(),
            accountKeyMaterial.userKeyPair,
          );
        } catch (e) {
          deviceLogins.drop();
          session.lock();
          throw e;
        }
        const connect = await deviceLogins.finish(
          profileId,
          biometricKeyMaterial.credentialId,
          assertion,
          prompt,
        );
        return { opened: true, ...(connect && { connect }) };
      },
      enrollBiometric: async ({ devicePublicKey, ...enrollment }) => {
        if (!secretsStore.isVaultUnlocked) {
          wipe(enrollment.prfOutput);
          return false;
        }
        const accountKey = secretsStore.exportAccountKey();
        let material: BiometricKeyMaterial;
        try {
          material = await wrapAccountKeyWithPrf(accountKey, enrollment);
        } finally {
          wipe(accountKey);
        }
        const { store } = latest.current;
        if (store.current()?.profile?.mode === "linked" && devicePublicKey) {
          // Needs a fresh password login (freshAuthProcedure); without one Touch ID only unlocks.
          try {
            await login.current.trpc.user.registerDeviceCredential.mutate({
              credentialId: material.credentialId,
              ...devicePublicKey,
            });
            material = { ...material, biometricDeviceLogin: "1" };
          } catch (e) {
            logError("Registering the extension's device credential failed", e);
          }
        }
        await store.saveBiometricKeyMaterial(material);
        return true;
      },
      removeBiometric: async () => {
        const { store } = latest.current;
        const material = store.biometricKeyMaterial;
        // Best-effort, as a sign-out on web: the server forgets the credential's device login too.
        if (hasDeviceLogin(material) && secretsStore.hasServerSession)
          await login.current.trpc.user.removeDeviceCredential
            .mutate({ credentialId: material.credentialId })
            .catch((e: unknown) => logError("Removing the device credential failed", e));
        const profileId = store.current()?.entry.profileId;
        if (profileId) await store.forgetQuickUnlock(profileId, { keepSession: true });
      },
    });
  }, []);

  return null;
}

const ServerSessionRevision = createContext(0);

/** Hands the client hooks a session that bumps `ServerSessionRevision` on every server session change. */
function TrackServerSession({ children }: { children: ReactNode }) {
  const session = useContext(SessionContext);
  const [revision, setRevision] = useState(0);
  const tracked = useMemo(
    () => trackServerSession(session, () => setRevision((n) => n + 1)),
    [session],
  );
  return (
    <SessionContext.Provider value={tracked}>
      <ServerSessionRevision.Provider value={revision}>{children}</ServerSessionRevision.Provider>
    </SessionContext.Provider>
  );
}

const SERVER_URL = import.meta.env.VITE_SERVER_URL;

/**
 * The extension's client: the same providers as the web app (session, sync, profiles in SQLite),
 * without a UI. Runs where there's a DOM and workers: Chrome's offscreen document, Firefox's event page.
 */
export function VaultHost(props: BridgeProps) {
  const [profiles] = useState(() => new ProfileStore(createWebDriver));
  return (
    <PreferencesProvider store={preferences}>
      <SessionProvider>
        <TrackServerSession>
          <ClientProvider serverUrl={SERVER_URL} deviceName={DEVICE_NAME}>
            <StoreProvider profiles={profiles} biometricSupport={async () => false}>
              <RecordsProvider>
                <HostBridge {...props} />
              </RecordsProvider>
            </StoreProvider>
          </ClientProvider>
        </TrackServerSession>
      </SessionProvider>
    </PreferencesProvider>
  );
}
