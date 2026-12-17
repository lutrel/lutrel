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
import type { BiometricPrompt, UnlockedState, VaultStatus } from "../shared/protocol";
import { passwordWrapChanged, type SeenWrap } from "./biometric";
import { clearClipboard } from "./clipboard";
import { createDeviceLogins } from "./device-login";
import { isFirstSyncPending } from "./first-sync";
import type { BiometricEnrollment, BiometricUnlockResult, HostDeps } from "./host-api";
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

/** The client hooks the bridge reads, kept current on every render. */
function useClientHooks() {
  const store = useStore();
  const session = useContext(SessionContext);
  const { unlock, unlockLocal, unlockByEmail, unlockError } = useUnlock();
  const { loginUser, loginError } = useLogin();
  const lock = useLock();
  const trpc = useTRPCClient();
  const records = useRecordsContext();
  const sync = useSyncStatus();
  const { connectWithDevice } = useConnectServer();
  const hooks = {
    store,
    session,
    unlock,
    unlockLocal,
    unlockByEmail,
    unlockError,
    loginUser,
    loginError,
    lock,
    trpc,
    records,
    sync,
    connectWithDevice,
  };
  const latest = useRef(hooks);
  latest.current = hooks;
  return latest;
}

type ClientHooks = ReturnType<typeof useClientHooks>["current"];
type When = (ready: () => boolean, forceRender: boolean) => Promise<void>;

/** What the `HostDeps` functions work on: the current hooks and the bridge's own state. */
type Bridge = {
  hooks: { current: ClientHooks };
  deviceLogins: ReturnType<typeof createDeviceLogins>;
  when: When;
  reportSeq: { current: number };
};

/** Resolved after each commit: the hooks' state (unlocked, errors) is read once React has it. */
function useCommitWaiters(): When {
  const [, setRevision] = useState(0);
  const waiters = useRef<{ ready: () => boolean; resolve: () => void }[]>([]);
  useEffect(() => {
    waiters.current = waiters.current.filter((waiter) => {
      if (!waiter.ready()) return true;
      waiter.resolve();
      return false;
    });
  });
  return (ready, forceRender) => {
    if (!forceRender && ready()) return Promise.resolve();
    return new Promise((resolve) => {
      waiters.current.push({ ready, resolve });
      if (forceRender) setRevision((n) => n + 1);
    });
  };
}

/** Reports the unlocked state when it changes; returns how many reports were sent. */
function useUnlockedReport(
  hooks: { current: ClientHooks },
  onUnlockedChange: BridgeProps["onUnlockedChange"],
) {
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
  const { store, session } = hooks.current;
  const snapshot = {
    unlocked: session.vaultUnlocked,
    profileId: store.current()?.entry.profileId,
    serverSessionId: secretsStore.sessionId,
  };
  // A new or dropped server session changes what a restart restores; a lock (here or signed out
  // elsewhere) drops it.
  useEffect(() => reportUnlocked(snapshot));
  return reportSeq;
}

/** The open profile's password wrap, to tell a password change (`passwordWrapChanged`). */
function wrapOf(store: ClientHooks["store"]): SeenWrap | null {
  const wrap = store.accountKeyMaterial?.encryptedAccountKey;
  const profileId = store.active?.entry.profileId;
  return profileId && wrap ? { profileId, wrap } : null;
}

/** A password change elsewhere drops the biometric unlock: its wrap opens the old key only. */
function useDropBiometricOnPasswordChange(store: ClientHooks["store"]) {
  const seenWrap = useRef<SeenWrap | null>(null);
  useEffect(() => {
    const now = wrapOf(store);
    const changed = passwordWrapChanged(seenWrap.current, now);
    seenWrap.current = now;
    if (!changed || !now || !store.biometricKeyMaterial) return;
    store.forgetQuickUnlock(now.profileId, { keepSession: true }).catch((e: unknown) => {
      logError("Dropping the biometric unlock after a password change failed", e);
    });
  });
}

function hostStatus({ store, session }: ClientHooks): VaultStatus {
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
}

async function restoreVault({ store, session }: ClientHooks, { profileId, bundle }: UnlockedState) {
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
}

async function firstSyncPending({ session, sync, store }: ClientHooks) {
  if (!session.vaultUnlocked || !store.vault) return false;
  return isFirstSyncPending({
    mode: session.mode,
    status: sync,
    cursors: await store.vault.getSyncCursors(),
  });
}

async function biometricPromptOf(
  { hooks, deviceLogins }: Bridge,
  profileId: string,
): Promise<BiometricPrompt | null> {
  deviceLogins.drop();
  const { profile, biometricKeyMaterial } = await hooks.current.store.selectProfile(profileId);
  if (!biometricKeyMaterial) return null;
  const { credentialId, prfSalt } = biometricKeyMaterial;
  const challenge = await deviceChallenge(deviceLogins, profileId, {
    linked: profile?.mode === "linked",
    material: biometricKeyMaterial,
  });
  return { credentialId, prfSalt, ...(challenge && { challenge }) };
}

/** The challenge (base64) of the device login a linked profile's prompt signs; none without one. */
async function deviceChallenge(
  deviceLogins: Bridge["deviceLogins"],
  profileId: string,
  { linked, material }: { linked: boolean; material: BiometricKeyMaterial },
) {
  if (!linked || !hasDeviceLogin(material)) return undefined;
  const challenge = await deviceLogins.begin(profileId, material.credentialId);
  return challenge && toBase64(challenge);
}

/** Runs `run`; on a failure the started device login is dropped (and `undo` runs) before it throws. */
async function dropOnFailure<T>(
  deviceLogins: Bridge["deviceLogins"],
  run: () => Promise<T>,
  undo?: () => void,
): Promise<T> {
  try {
    return await run();
  } catch (e) {
    deviceLogins.drop();
    undo?.();
    throw e;
  }
}

/** Opens the profile with the account key the PRF output unwraps; null without an enrollment. */
async function openWithPrf(
  { hooks, deviceLogins }: Bridge,
  profileId: string,
  prfOutput: Uint8Array,
) {
  const { store, session } = hooks.current;
  const { profile, accountKeyMaterial, biometricKeyMaterial, vault } =
    await store.selectProfile(profileId);
  if (!profile || !accountKeyMaterial || !biometricKeyMaterial) {
    wipe(prfOutput);
    deviceLogins.drop();
    return null;
  }
  const accountKey = await dropOnFailure(deviceLogins, () =>
    unwrapAccountKeyWithPrf(biometricKeyMaterial, prfOutput),
  );
  // Offline until the device login (if any) attaches a session: see device-login.ts.
  await dropOnFailure(
    deviceLogins,
    async () =>
      session.unlockWithAccountKey(
        profile.mode,
        accountKey,
        await vault.getVaults(),
        accountKeyMaterial.userKeyPair,
      ),
    () => session.lock(),
  );
  return { credentialId: biometricKeyMaterial.credentialId };
}

async function biometricUnlockOf(
  bridge: Bridge,
  profileId: string,
  prfOutput: Uint8Array,
  { assertion, prompt }: Parameters<HostDeps["biometricUnlock"]>[2],
): Promise<BiometricUnlockResult> {
  const opened = await openWithPrf(bridge, profileId, prfOutput);
  if (!opened) return { opened: false };
  const connect = await bridge.deviceLogins.finish(
    profileId,
    opened.credentialId,
    assertion,
    prompt,
  );
  return { opened: true, ...(connect && { connect }) };
}

/** The open vault's account key wrapped with the PRF output (wiped); null while locked. */
async function wrapOpenAccountKey(
  enrollment: Omit<BiometricEnrollment, "devicePublicKey">,
): Promise<BiometricKeyMaterial | null> {
  if (!secretsStore.isVaultUnlocked) {
    wipe(enrollment.prfOutput);
    return null;
  }
  const accountKey = secretsStore.exportAccountKey();
  try {
    return await wrapAccountKeyWithPrf(accountKey, enrollment);
  } finally {
    wipe(accountKey);
  }
}

const isLinkedProfile = (store: ClientHooks["store"]) =>
  store.current()?.profile?.mode === "linked";

/** Registers the device credential; needs a fresh password login, without one Touch ID only unlocks. */
async function withDeviceLogin(
  trpc: ClientHooks["trpc"],
  material: BiometricKeyMaterial,
  devicePublicKey: NonNullable<BiometricEnrollment["devicePublicKey"]>,
): Promise<BiometricKeyMaterial> {
  try {
    await trpc.user.registerDeviceCredential.mutate({
      credentialId: material.credentialId,
      ...devicePublicKey,
    });
    return { ...material, biometricDeviceLogin: "1" };
  } catch (e) {
    logError("Registering the extension's device credential failed", e);
    return material;
  }
}

async function enrollBiometricOf(
  { hooks }: Bridge,
  { devicePublicKey, ...enrollment }: BiometricEnrollment,
) {
  const material = await wrapOpenAccountKey(enrollment);
  if (!material) return false;
  const { store, trpc } = hooks.current;
  const saved =
    devicePublicKey && isLinkedProfile(store)
      ? await withDeviceLogin(trpc, material, devicePublicKey)
      : material;
  await store.saveBiometricKeyMaterial(saved);
  return true;
}

async function removeBiometricOf({ hooks }: Bridge) {
  const { store, trpc } = hooks.current;
  const material = store.biometricKeyMaterial;
  // Best-effort, as a sign-out on web: the server forgets the credential's device login too.
  if (hasDeviceLogin(material) && secretsStore.hasServerSession)
    await trpc.user.removeDeviceCredential
      .mutate({ credentialId: material.credentialId })
      .catch((e: unknown) => logError("Removing the device credential failed", e));
  const profileId = store.current()?.entry.profileId;
  if (profileId) await store.forgetQuickUnlock(profileId, { keepSession: true });
}

async function lockHost({ hooks, deviceLogins }: Bridge) {
  deviceLogins.drop();
  // Its keys go with the lock: nothing could use the session after it.
  if (secretsStore.hasServerSession) await endServerSession(hooks.current.trpc);
  hooks.current.lock();
}

/** Right after an unlock the records are still being decrypted: waits for them. */
async function decryptedRecords({ hooks, when }: Bridge) {
  await when(() => !hooks.current.session.vaultUnlocked || hooks.current.records.ready, false);
  return hooks.current.records.records;
}

function hostDeps(bridge: Bridge): HostDeps {
  const { hooks, when } = bridge;
  const current = () => hooks.current;
  return {
    ready: () => when(() => current().store.loaded, false),
    settled: () => when(() => true, true),
    status: () => hostStatus(current()),
    exportUnlocked: () => exportUnlocked(current().store.current()?.entry.profileId),
    signIn: (email, password, prompt) => {
      const { store, unlockByEmail, unlock, loginUser } = current();
      return signInToAccount(
        { profiles: store.profiles, unlockByEmail, loginUser, unlock },
        email,
        password,
        prompt,
      );
    },
    unlock: async (profileId, password, prompt) => {
      await current().store.selectProfile(profileId);
      return await current().unlockLocal(password, prompt);
    },
    failure: () => ({ loginError: current().loginError, unlockError: current().unlockError }),
    restore: (unlocked) => restoreVault(current(), unlocked),
    lock: () => lockHost(bridge),
    reportSeq: () => bridge.reportSeq.current,
    records: () => decryptedRecords(bridge),
    syncing: () => firstSyncPending(current()),
    clearClipboard: () => {
      if (!clearClipboard()) logError("Clearing the clipboard failed");
    },
    canWrite: (vaultId) => vaultLookups(current().records.vaults).canWrite(vaultId),
    createRecord: async (data) => {
      const created = await requireActive(current().store).records.create(data);
      await current().records.refreshRecord(created.recordId);
    },
    updateRecord: async (record, data) => {
      const updated = await requireActive(current().store).records.update(record, data);
      await current().records.refreshRecord(updated.recordId);
    },
    biometricPrompt: (profileId) => biometricPromptOf(bridge, profileId),
    biometricUnlock: (profileId, prfOutput, login) =>
      biometricUnlockOf(bridge, profileId, prfOutput, login),
    enrollBiometric: (enrollment) => enrollBiometricOf(bridge, enrollment),
    removeBiometric: () => removeBiometricOf(bridge),
  };
}

/** The client hooks behind `HostDeps`; renders nothing. */
function HostBridge({ onDeps, onUnlockedChange }: BridgeProps) {
  const hooks = useClientHooks();
  useAutoReconnect();
  // A password session renews the credential's device logins (SESSION_MAX_AGE_MS since then).
  useLinkDeviceCredential();
  const [deviceLogins] = useState(() =>
    createDeviceLogins({
      start: (credentialId) => startDeviceLogin(hooks.current.trpc, credentialId),
      connect: (serverLogin) => hooks.current.connectWithDevice(serverLogin),
      forget: (profileId) =>
        hooks.current.store.forgetQuickUnlock(profileId, { keepSession: true }),
    }),
  );
  const when = useCommitWaiters();
  const reportSeq = useUnlockedReport(hooks, onUnlockedChange);
  useDropBiometricOnPasswordChange(hooks.current.store);

  const onDepsRef = useRef(onDeps);
  useEffect(() => {
    onDepsRef.current(hostDeps({ hooks, deviceLogins, when, reportSeq }));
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
