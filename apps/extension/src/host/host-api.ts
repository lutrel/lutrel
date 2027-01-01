import {
  type ConnectResult,
  type LoginError,
  recordDataOf,
  type SecondFactorPrompt,
  type UnlockError,
} from "@repo/client";
import type { DeviceAssertion, DeviceCredentialPublicKey } from "@repo/crypto";
import type { DecryptedRecord, RecordData } from "@repo/schema";
import { fromBase64, logError } from "@repo/util";
import type {
  BiometricPrompt,
  HostReply,
  HostRequest,
  OriginLogin,
  SignInError,
  UnlockedState,
  VaultStatus,
} from "../shared/protocol";
import { listLogins, loginCredentials, loginTotp } from "./logins";
import { createPasskey, holdsExcluded, passkeyAccount, passkeysFor, signPasskey } from "./passkeys";
import { newLoginData, offersUpdateOf, saveOffer, updatedLoginData } from "./save-login";

/** What the vault host's React tree (`VaultHost`) gives the request handler. */
export type HostDeps = {
  /** Resolves once the profile list was read. */
  ready: () => Promise<void>;
  /** Resolves after React committed what the last call changed, so `status` is current. */
  settled: () => Promise<void>;
  status: () => VaultStatus;
  /** The unlocked vault to keep in `storage.session`; null while locked. */
  exportUnlocked: () => UnlockedState | null;
  signIn: (
    email: string,
    password: string,
    prompt: SecondFactorPrompt,
    secretKey?: string | null,
  ) => Promise<boolean>;
  hasSecretKey: (profileId: string) => Promise<boolean>;
  unlock: (profileId: string, password: string, prompt: SecondFactorPrompt) => Promise<boolean>;
  /** Why the last sign-in or unlock failed, as the client hooks recorded it. */
  failure: () => { loginError?: LoginError; unlockError?: UnlockError };
  restore: (unlocked: UnlockedState) => Promise<boolean>;
  lock: () => Promise<void>;
  /** How many unlocked-state reports the host sent so far (`HostReply.seq`). */
  reportSeq: () => number;
  /** The open vault's records once decrypted; none while locked. */
  records: () => Promise<readonly DecryptedRecord[]>;
  /** The open vault's profile never synced: its records may still be on the server only. */
  syncing: () => Promise<boolean>;
  clearClipboard: () => void;
  /** Whether this user may write to the vault (a shared vault can be read-only). */
  canWrite: (vaultId: string) => boolean;
  /** A new record in the personal vault, written locally (the sync pushes it). */
  createRecord: (data: RecordData) => Promise<void>;
  updateRecord: (record: DecryptedRecord, data: RecordData) => Promise<void>;
  /** What the WebAuthn prompt needs for the profile's biometric unlock; null without an enrollment. */
  biometricPrompt: (profileId: string) => Promise<BiometricPrompt | null>;
  /**
   * Opens the profile with the account key the PRF output (wiped) unwraps, then finishes the
   * device login `biometricPrompt` started with the `assertion` (none: it stays `offline`).
   */
  biometricUnlock: (
    profileId: string,
    prfOutput: Uint8Array,
    login: { assertion?: DeviceAssertion; prompt: SecondFactorPrompt },
  ) => Promise<BiometricUnlockResult>;
  /**
   * Wraps the open vault's account key with the PRF output (wiped) and stores the enrollment; a
   * linked profile registers `devicePublicKey` for the device login, where the server takes it.
   */
  enrollBiometric: (enrollment: BiometricEnrollment) => Promise<boolean>;
  /** Drops the open profile's biometric enrollment. */
  removeBiometric: () => Promise<void>;
  /** The profile's changes not yet on the server. */
  countPendingChanges: (profileId: string) => Promise<number>;
  /** Deletes the profile from this device, ending its session and locking first. */
  removeProfile: (profileId: string) => Promise<void>;
};

/** `connect`: how the device login went, when there was one to finish. */
export type BiometricUnlockResult = { opened: boolean; connect?: ConnectResult };

export type BiometricEnrollment = Omit<BiometricPrompt, "challenge"> & {
  prfOutput: Uint8Array;
  devicePublicKey?: DeviceCredentialPublicKey;
};

/**
 * The popup can't answer a prompt mid-login: it sends the code with the request. The code is
 * tried once; asked again (wrong code) or with none, the login is cancelled and says why.
 */
function codePrompt(code: string | undefined) {
  let asked = 0;
  const prompt: SecondFactorPrompt = async ({ invalid }) => {
    asked += 1;
    return !invalid && code ? code : null;
  };
  const error = (): SignInError | undefined => {
    if (asked === 0) return undefined;
    if (!code) return "second_factor_required";
    return asked > 1 ? "second_factor_invalid" : undefined;
  };
  return { prompt, error };
}

/** One handler per request type, each given its own request. */
type HostHandlers = {
  [T in HostRequest["type"]]: (request: Extract<HostRequest, { type: T }>) => Promise<HostReply>;
};

/** Handles the background's requests on top of `deps`. */
export function createHostApi(deps: HostDeps) {
  async function reply(error?: SignInError): Promise<HostReply> {
    await deps.settled();
    return {
      status: deps.status(),
      unlocked: deps.exportUnlocked(),
      seq: deps.reportSeq(),
      ...(error && { error }),
    };
  }

  async function open(
    run: (prompt: SecondFactorPrompt) => Promise<boolean>,
    secondFactorCode: string | undefined,
  ): Promise<HostReply> {
    // Another account or profile: the open one locks first, as on web.
    if (deps.exportUnlocked()) await deps.lock();
    const code = codePrompt(secondFactorCode);
    let opened = false;
    try {
      opened = await run(code.prompt);
    } catch (e) {
      logError("Extension sign-in failed", e);
    }
    if (opened) return await reply();
    await deps.settled();
    const { loginError, unlockError } = deps.failure();
    return await reply(code.error() ?? loginError ?? unlockError ?? "failed");
  }

  /** The offer the open vault makes for a captured login; none while locked. */
  async function offerFor(login: OriginLogin) {
    if (!deps.exportUnlocked()) return undefined;
    return saveOffer(await deps.records(), login, deps.canWrite);
  }

  /**
   * Saves the login as offered now, and only if that is what the user saw: the update of
   * `recordId` (offered, or picked from the offer's choice), or a new login without one.
   */
  async function saveLogin(login: OriginLogin, recordId: string | undefined): Promise<boolean> {
    const offer = await offerFor(login);
    try {
      if (offer?.kind === "save" && recordId === undefined) {
        await deps.createRecord(newLoginData(login));
        return true;
      }
      if (!offersUpdateOf(offer, recordId)) return false;
      const record = (await deps.records()).find((own) => own.recordId === recordId);
      const data = record && updatedLoginData(record, login.password);
      if (!record || !data) return false;
      await deps.updateRecord(record, data);
      return true;
    } catch (e) {
      logError("Saving a captured login failed", e);
      return false;
    }
  }

  /**
   * A new passkey for the page's request, saved in the personal vault before the page gets it;
   * `exists` when the vault holds one of the request's excluded credentials. None while locked.
   */
  async function newPasskey(request: Extract<HostRequest, { type: "createPasskey" }>) {
    if (!deps.exportUnlocked()) return undefined;
    const records = await deps.records();
    if (holdsExcluded(records, request.rpId, request.request.excludeCredentials))
      return "exists" as const;
    try {
      const made = await createPasskey(request);
      await deps.createRecord(made.record);
      return made.credential;
    } catch (e) {
      logError("Saving a passkey failed", e);
      return undefined;
    }
  }

  /**
   * The chosen passkey's assertion, once its new sign count and last use are saved (they sync);
   * none while locked, for a passkey the request may not use, or when the save failed.
   */
  async function signIn(request: Extract<HostRequest, { type: "signPasskey" }>) {
    if (!deps.exportUnlocked()) return undefined;
    const { rpId, credentialId } = request;
    const passkey = passkeysFor(await deps.records(), rpId, request.request.allowCredentials).find(
      (own) => own.credentialId === credentialId,
    );
    if (!passkey) return undefined;
    try {
      const signed = await signPasskey({
        request: request.request,
        origin: request.origin,
        passkey,
      });
      // A read-only shared vault can't take the count: the RP sees it stay (a synced passkey's case).
      if (deps.canWrite(passkey.vaultId)) {
        const { signCount, lastUsedAt } = signed;
        const data = recordDataOf(passkey);
        if (data.type === "passkey")
          await deps.updateRecord(passkey, { ...data, signCount, lastUsedAt });
      }
      return signed.assertion;
    } catch (e) {
      logError("Signing in with a passkey failed", e);
      return undefined;
    }
  }

  async function biometricUnlock(
    request: Extract<HostRequest, { type: "biometricUnlock" }>,
  ): Promise<HostReply> {
    if (deps.exportUnlocked()) await deps.lock();
    const code = codePrompt(request.secondFactorCode);
    let result: BiometricUnlockResult = { opened: false };
    try {
      result = await deps.biometricUnlock(request.profileId, fromBase64(request.prfOutput), {
        ...(request.assertion && { assertion: request.assertion }),
        prompt: code.prompt,
      });
    } catch (e) {
      logError("Extension biometric unlock failed", e);
    }
    if (!result.opened) return await reply("failed");
    // As for a password unlock: the account asks for a code, and none or a wrong one cancels it.
    if (result.connect === "second_factor") {
      await deps.lock();
      return await reply(code.error() ?? "second_factor_expired");
    }
    return await reply();
  }

  async function enrollBiometric(
    request: Extract<HostRequest, { type: "enrollBiometric" }>,
  ): Promise<HostReply> {
    let enrolled = false;
    try {
      if (deps.exportUnlocked())
        enrolled = await deps.enrollBiometric({
          credentialId: request.credentialId,
          prfSalt: request.prfSalt,
          prfOutput: fromBase64(request.prfOutput),
          ...(request.publicKey !== undefined &&
            request.algorithm !== undefined && {
              devicePublicKey: { publicKey: request.publicKey, algorithm: request.algorithm },
            }),
        });
    } catch (e) {
      logError("Extension biometric enrollment failed", e);
    }
    return await reply(enrolled ? undefined : "failed");
  }

  /** Undefined when it can't be counted: the confirm then warns without a number, as on web. */
  async function pendingChanges(profileId: string): Promise<number | undefined> {
    try {
      return await deps.countPendingChanges(profileId);
    } catch (e) {
      logError("Counting unsynced changes failed", e);
      return undefined;
    }
  }

  async function removeProfile(profileId: string): Promise<boolean> {
    try {
      await deps.removeProfile(profileId);
      return true;
    } catch (e) {
      logError("Removing a profile from this device failed", e);
      return false;
    }
  }

  async function restore(unlocked: UnlockedState): Promise<HostReply> {
    if (!deps.exportUnlocked()) {
      try {
        await deps.restore(unlocked);
      } catch (e) {
        logError("Restoring the unlocked vault failed", e);
      }
    }
    return await reply();
  }

  /** The records while unlocked; undefined while locked. */
  async function unlockedRecords() {
    return deps.exportUnlocked() !== null ? await deps.records() : undefined;
  }

  // The background answers these itself; the host only reports its state.
  const statusOnly = async () => await reply();

  const handlers: HostHandlers = {
    status: statusOnly,
    signIn: (request) =>
      open(
        (prompt) => deps.signIn(request.email, request.password, prompt, request.secretKey),
        request.secondFactorCode,
      ),
    unlock: (request) =>
      open(
        (prompt) => deps.unlock(request.profileId, request.password, prompt),
        request.secondFactorCode,
      ),
    secretKeyStored: async (request) => {
      const secretKeyStored = await deps.hasSecretKey(request.profileId);
      return { ...(await reply()), secretKeyStored };
    },
    restore: (request) => restore(request.unlocked),
    lock: async () => {
      await deps.lock();
      return await reply();
    },
    logins: async (request) => {
      const list = listLogins(await deps.records(), request.query, request.pageUrl);
      const logins = (await deps.syncing()) ? { ...list, syncing: true as const } : list;
      return { ...(await reply()), logins };
    },
    credentials: async (request) => {
      const credentials = loginCredentials(await deps.records(), request.recordId);
      return { ...(await reply()), ...(credentials && { credentials }) };
    },
    totp: async (request) => {
      const totp = await loginTotp(await deps.records(), request.recordId);
      return { ...(await reply()), ...(totp && { totp }) };
    },
    armClipboardClear: statusOnly,
    clearClipboard: async () => {
      deps.clearClipboard();
      return await reply();
    },
    saveOffer: async (request) => {
      const offer = await offerFor(request.login);
      return { ...(await reply()), ...(offer && { saveOffer: offer }) };
    },
    saveLogin: async (request) => {
      const saved = await saveLogin(request.login, request.recordId);
      return { ...(await reply()), saved };
    },
    passkeyOffer: async (request) => {
      const records = await unlockedRecords();
      const exists = !!records && holdsExcluded(records, request.rpId, request.excludeCredentials);
      return { ...(await reply()), ...(exists && { passkeyExists: true as const }) };
    },
    createPasskey: async (request) => {
      const made = await newPasskey(request);
      if (made === "exists") return { ...(await reply()), passkeyExists: true };
      return { ...(await reply()), ...(made && { passkey: made }) };
    },
    passkeyAccounts: async (request) => {
      const records = await unlockedRecords();
      const accounts =
        records && passkeysFor(records, request.rpId, request.allowCredentials).map(passkeyAccount);
      return { ...(await reply()), ...(accounts && { passkeyAccounts: accounts }) };
    },
    signPasskey: async (request) => {
      const assertion = await signIn(request);
      return { ...(await reply()), ...(assertion && { assertion }) };
    },
    pendingLogin: statusOnly,
    savePending: statusOnly,
    dismissPending: statusOnly,
    desktopStatus: statusOnly,
    desktopPair: statusOnly,
    desktopPairCancel: statusOnly,
    desktopUnlock: statusOnly,
    desktopForget: statusOnly,
    biometricPrompt: async (request) => {
      // Picking a profile needs a locked vault; an open one has nothing to prompt for.
      const prompt = deps.exportUnlocked() ? null : await deps.biometricPrompt(request.profileId);
      return { ...(await reply()), ...(prompt && { biometricPrompt: prompt }) };
    },
    biometricUnlock,
    enrollBiometric,
    removeBiometric: async () => {
      if (deps.exportUnlocked()) await deps.removeBiometric();
      return await reply();
    },
    pendingChanges: async (request) => {
      const count = await pendingChanges(request.profileId);
      return { ...(await reply()), ...(count !== undefined && { pendingChanges: count }) };
    },
    removeProfile: async (request) => {
      const removed = await removeProfile(request.profileId);
      return { ...(await reply()), removed };
    },
  };

  return async function handle(request: HostRequest): Promise<HostReply> {
    await deps.ready();
    // TypeScript can't tie the handler's request type to request.type: the table's type does.
    const run = handlers[request.type] as (request: HostRequest) => Promise<HostReply>;
    return await run(request);
  };
}
