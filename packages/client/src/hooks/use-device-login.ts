import { type BiometricKeyMaterial, wipe } from "@repo/crypto";
import { DEVICE_LOGIN_TTL_MS } from "@repo/schema";
import { secretsStore } from "@repo/store";
import { logError } from "@repo/util";
import { useContext, useEffect } from "react";
import { DeviceLoginRejectedError, type PendingDeviceLogin, startDeviceLogin } from "../login";
import { SessionContext } from "../providers/SessionProvider";
import { useStore } from "../providers/StoreProvider";
import { biometricAuthenticator } from "../util/biometric-authenticator";
import { useTRPCClient } from "../util/trpc";
import type { ConnectResult, useConnectServer } from "./use-connect-server";

/** A minute's margin, so a prepared login is still on the server when it's used. */
export const PREPARED_MAX_AGE_MS = DEVICE_LOGIN_TTL_MS - 60_000;

export function hasDeviceLogin(
  material: BiometricKeyMaterial | null | undefined,
): material is BiometricKeyMaterial {
  return material?.biometricDeviceLogin !== undefined;
}

/** How long a dropped prepared login waits before its discard: a remount (strict mode too) takes it back. */
export const DROP_GRACE_MS = 1_000;

type PreparedLogin = {
  credentialId: string;
  preparedAt: number;
  failed: boolean;
  login: Promise<PendingDeviceLogin | undefined>;
};

// App-wide, like the connect: the unlock screen remounts while its prepared login stays usable.
let prepared: PreparedLogin | undefined;
let dropTimer: ReturnType<typeof setTimeout> | undefined;

function cancelDrop() {
  clearTimeout(dropTimer);
  dropTimer = undefined;
}

function takePrepared() {
  cancelDrop();
  const taken = prepared;
  prepared = undefined;
  return taken;
}

function discardPrepared(entry: PreparedLogin | undefined) {
  void entry?.login.then((login) => login?.discard());
}

/**
 * Device logins (`startDeviceLogin`) for the biometric unlock. `prepare`
 * starts one ahead of the click: Safari only shows the WebAuthn prompt close
 * to the user's gesture, and a server round trip in between can lose it.
 * A fresh prepared login for the same credential is reused, so remounts and
 * retries don't spend the per-IP device login limit.
 * A credential the server refuses (revoked, expired) is forgotten on the
 * device, so the next password unlock offers enrolling again.
 */
export function useDeviceLogin() {
  const trpc = useTRPCClient();
  const store = useStore();

  function start(credentialId: string) {
    return startDeviceLogin(trpc, credentialId).catch((e: unknown) => {
      if (e instanceof DeviceLoginRejectedError) void forget();
      else logError("Starting the device login failed", e);
      return undefined;
    });
  }

  function prepare(credentialId: string) {
    cancelDrop();
    if (
      prepared?.credentialId === credentialId &&
      !prepared.failed &&
      Date.now() - prepared.preparedAt < PREPARED_MAX_AGE_MS
    )
      return;
    discardPrepared(takePrepared());
    const entry: PreparedLogin = {
      credentialId,
      preparedAt: Date.now(),
      failed: false,
      login: start(credentialId),
    };
    void entry.login.then((login) => {
      if (!login) entry.failed = true;
    });
    prepared = entry;
  }

  function drop() {
    cancelDrop();
    dropTimer = setTimeout(() => discardPrepared(takePrepared()), DROP_GRACE_MS);
  }

  /** The prepared login when fresh, else a new one. Undefined when the server can't start one. */
  async function take(credentialId: string): Promise<PendingDeviceLogin | undefined> {
    const entry = takePrepared();
    if (entry?.credentialId !== credentialId) discardPrepared(entry);
    const login = entry?.credentialId === credentialId ? await entry.login : undefined;
    if (login && Date.now() - login.startedAt < PREPARED_MAX_AGE_MS) return login;
    login?.discard();
    return await start(credentialId);
  }

  /** After the connect: a refused device login drops the dead enrollment. */
  function settle(login: PendingDeviceLogin, result: ConnectResult) {
    login.discard();
    if (result === "rejected") void forget();
    return result;
  }

  async function forget() {
    try {
      await store.forgetQuickUnlock();
    } catch (e) {
      logError("Removing the biometric unlock failed", e);
    }
  }

  return { prepare, drop, take, settle };
}

/**
 * Reattach server auth through the biometric prompt alone (an unlocked
 * `offline` vault, no password in memory). The account key the prompt also
 * opens isn't needed: it's wiped.
 */
export async function reconnectWithDevice(
  profileId: string,
  material: BiometricKeyMaterial,
  deviceLogin: ReturnType<typeof useDeviceLogin>,
  connectWithDevice: ReturnType<typeof useConnectServer>["connectWithDevice"],
): Promise<ConnectResult> {
  const login = await deviceLogin.take(material.credentialId);
  if (!login) return "unreachable";
  try {
    const { accountKey, assertion } = await biometricAuthenticator().authenticate(material, {
      profileId,
      challenge: login.challenge,
    });
    wipe(accountKey);
    if (!assertion) return "unreachable";
    const result = await connectWithDevice((session, email, ask) =>
      login.finish(assertion, session, email, ask),
    );
    return deviceLogin.settle(login, result);
  } finally {
    login.discard();
  }
}

// App-wide, like the connect: the hook is mounted in more than one route tree.
let linkedFor: string | undefined;

/**
 * Once online after a password login, note this device's credential on the
 * session (`user.linkDeviceCredential`): revoking the session then removes it,
 * signing out the others keeps it, and it counts as a recent password login
 * for the credential. Mounted in the unlocked tree.
 */
export function useLinkDeviceCredential() {
  const { mode } = useContext(SessionContext);
  const store = useStore();
  const trpc = useTRPCClient();
  const material = store.biometricKeyMaterial;
  const credentialId = hasDeviceLogin(material) ? material.credentialId : undefined;

  useEffect(() => {
    if (mode !== "online" || !credentialId) return;
    const key = `${secretsStore.sessionId}:${credentialId}`;
    if (linkedFor === key) return;
    linkedFor = key;
    trpc.user.linkDeviceCredential.mutate({ credentialId }).catch((e: unknown) => {
      logError("Linking the device credential failed", e);
    });
  }, [mode, credentialId, trpc]);
}
