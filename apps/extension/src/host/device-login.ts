import {
  type ConnectResult,
  DeviceLoginRejectedError,
  type PendingDeviceLogin,
  type SecondFactorPrompt,
  type ServerLogin,
} from "@repo/client";
import type { DeviceAssertion } from "@repo/crypto";
import { logError } from "@repo/util";

export type DeviceLoginDeps = {
  /** `login.startDeviceLogin` for the credential (`startDeviceLogin`). */
  start: (credentialId: string) => Promise<PendingDeviceLogin>;
  /** Attaches the session the login brings to the open vault (`connectWithDevice`). */
  connect: (login: ServerLogin) => Promise<ConnectResult>;
  /** Drops the profile's biometric enrollment, whose credential the server refused. */
  forget: (profileId: string) => Promise<void>;
};

type Started = {
  profileId: string;
  credentialId: string;
  login?: PendingDeviceLogin;
  rejected?: true;
};

/**
 * The device login of one Touch ID unlock, in the host: `begin` starts it for the prompt (its
 * challenge goes to the page that prompts), `finish` takes the signed assertion once the vault
 * is open. Its private key and the session key never leave the host. A credential the server
 * refuses is forgotten, as on web (docs/architecture/auth.md, device login).
 */
export function createDeviceLogins(deps: DeviceLoginDeps) {
  let started: Started | null = null;

  function drop() {
    started?.login?.discard();
    started = null;
  }

  /** The challenge to sign; undefined when the server can't start a login (the unlock stays offline). */
  async function begin(profileId: string, credentialId: string): Promise<Uint8Array | undefined> {
    drop();
    const entry: Started = { profileId, credentialId };
    started = entry;
    try {
      const login = await deps.start(credentialId);
      if (started !== entry) {
        login.discard();
        return undefined;
      }
      entry.login = login;
      return login.challenge;
    } catch (e) {
      if (e instanceof DeviceLoginRejectedError) entry.rejected = true;
      else logError("Starting the extension's device login failed", e);
      return undefined;
    }
  }

  /** How the login went; undefined when none was started for this credential or nothing was signed. */
  async function finish(
    profileId: string,
    credentialId: string,
    assertion: DeviceAssertion | undefined,
    prompt: SecondFactorPrompt,
  ): Promise<ConnectResult | undefined> {
    const entry = started;
    started = null;
    if (!entry || entry.profileId !== profileId || entry.credentialId !== credentialId) {
      entry?.login?.discard();
      return undefined;
    }
    const { login } = entry;
    try {
      let result: ConnectResult | undefined;
      if (entry.rejected) result = "rejected";
      else if (login && assertion)
        result = await deps.connect((session, email) =>
          login.finish(assertion, session, email, prompt),
        );
      if (result === "rejected")
        await deps.forget(profileId).catch((e: unknown) => {
          logError("Removing the refused biometric unlock failed", e);
        });
      return result;
    } finally {
      login?.discard();
    }
  }

  return { begin, finish, drop };
}
