import { normalizeEmail, wipe } from "@repo/crypto";
import type { AccountKeyMaterial } from "@repo/schema";
import { type LocalProfile, secretsStore } from "@repo/store";
import { logError } from "@repo/util";
import { useCallback, useContext, useRef, useState } from "react";
import { opensPasswordWrap } from "../account/change-password";
import { HeldSession } from "../account/held-session";
import {
  LinkAccountMismatchError,
  type LinkedAccount,
  LinkRejectedError,
  localVaultKeyring,
  registerLocalVault,
} from "../account/link-local-vault";
import { LoginThrottledError } from "../login";
import { SessionContext } from "../providers/SessionProvider";
import { type ActiveProfile, useStore } from "../providers/StoreProvider";
import {
  RegistrationFinishFailedError,
  RegistrationStartFailedError,
  RegistrationUnconfirmedError,
} from "../register";
import { endServerSession } from "../util/end-server-session";
import { persistSession } from "../util/persist-session";
import { useTRPCClient } from "../util/trpc";

/**
 * - `wrong_password`: the password doesn't open this vault
 * - `registration_failed`: the server refused the account (e.g. registration
 *   needs an invite) or couldn't be reached
 * - `registration_unconfirmed`: no answer about the account and no login to it:
 *   it may exist, linking again finishes it
 * - `rejected`: the email belongs to another account
 * - `throttled`: too many login attempts, retry later
 * - `unreachable`: the login after the registration didn't get through; the
 *   account may exist, linking again finishes it
 * - `demo`: a demo vault never gets an account (its password is public)
 * - `failed`: no unlocked local vault to link, it was locked meanwhile, or
 *   storing the link failed
 */
export type LinkAccountError =
  | "demo"
  | "wrong_password"
  | "registration_failed"
  | "registration_unconfirmed"
  | "rejected"
  | "throttled"
  | "unreachable"
  | "failed";

export const LINK_ACCOUNT_ERROR_MESSAGES: Record<LinkAccountError, string> = {
  demo: "A demo vault can't be linked to an account.",
  wrong_password: "That isn't this vault's password.",
  registration_failed:
    "The server didn't create the account. Registration may need an invite, or the invite is invalid or for another email.",
  registration_unconfirmed:
    "We couldn't tell whether the account was created. Try again: if it was, that finishes connecting it. Your recovery key still opens this vault, and it's the account's key too if the account exists.",
  rejected: "This email belongs to another account. Use another email.",
  throttled: "Too many attempts. Wait a few minutes and try again.",
  unreachable: "The server couldn't be reached. Try again; nothing on this device was changed.",
  failed: "Creating the account failed. Try again.",
};

/**
 * Create an online account from the unlocked local vault (ADR 0001 D9), with
 * the same password and the vault's own keys: nothing is re-encrypted and the
 * recovery key stays valid. The profile becomes `linked` and goes online; its
 * first sync uploads every vault's records with their history (the outbox
 * holds all of it), and an interrupted upload resumes with the next sync.
 */
export function useLinkAccount() {
  const [linkError, setLinkError] = useState<LinkAccountError>();
  const [linking, setLinking] = useState(false);
  const { linkServer } = useContext(SessionContext);
  const store = useStore();
  const trpc = useTRPCClient();
  // An unanswered attempt may have created the account: a later failure can't deny it.
  const unanswered = useRef<string>(undefined);

  /** `invite`: needed when the server has registration disabled. Resolves whether it worked. */
  async function linkAccount(email: string, password: string, invite?: string): Promise<boolean> {
    setLinkError(undefined);
    setLinking(true);
    try {
      const error = await link(normalizeEmail(email), password, invite || undefined);
      setLinkError(error);
      return error === undefined;
    } finally {
      setLinking(false);
    }
  }

  async function link(
    email: string,
    password: string,
    invite: string | undefined,
  ): Promise<LinkAccountError | undefined> {
    const epoch = secretsStore.lockEpoch;
    const target = linkTarget(store.current());
    if (typeof target === "string") return target;
    const { active, material } = target;

    // ADR 0001 D9: the password is verified locally first.
    if (!(await opensPasswordWrap(password, material))) return "wrong_password";
    const keyring = await readKeyring(active, material);
    if (!keyring) return "failed";

    // Locked during the password check: there is no key to upload.
    if (secretsStore.lockEpoch !== epoch) return "failed";
    const accountKey = secretsStore.exportAccountKey();
    let linked: LinkedAccount;
    try {
      linked = await registerLocalVault(trpc, email, password, keyring, accountKey, invite);
    } catch (e) {
      if (e instanceof LinkAccountMismatchError) await endForeignSession(e.session);
      return attemptFailure(email, e);
    } finally {
      wipe(accountKey);
    }

    const session = HeldSession.of(linked.session);
    try {
      return await adoptAccount(
        { profileId: active.entry.profileId, epoch, email, material },
        linked.info,
        session,
      );
    } finally {
      session.release();
    }
  }

  function attemptFailure(email: string, e: unknown): LinkAccountError {
    if (e instanceof RegistrationUnconfirmedError) unanswered.current = email;
    const failure = linkFailure(e);
    return failure === "registration_failed" && unanswered.current === email
      ? "registration_unconfirmed"
      : failure;
  }

  async function readKeyring(active: ActiveProfile, material: AccountKeyMaterial) {
    try {
      const recovery = await active.vault.getRecoveryKeyMaterial();
      return recovery && localVaultKeyring(material, recovery, await active.vault.getVaults());
    } catch (e) {
      logError("Reading the local vault's keys failed", e);
      return null;
    }
  }

  /** Makes the profile the new account's, unless the vault was locked or switched meanwhile. */
  async function adoptAccount(
    {
      profileId,
      epoch,
      email,
      material,
    }: { profileId: string; epoch: number; email: string; material: AccountKeyMaterial },
    info: LinkedAccount["info"],
    session: HeldSession,
  ): Promise<LinkAccountError | undefined> {
    // Locked or switched meanwhile: the account exists, linking again finishes it.
    if (secretsStore.lockEpoch !== epoch || store.current()?.entry.profileId !== profileId)
      return "failed";
    // Another profile on this device is that account already: the registry holds it once.
    if (store.profiles.some((p) => p.userId === info.userId && p.profileId !== profileId)) {
      logError("This device has a profile for the account already");
      return "failed";
    }

    const profile: LocalProfile = { profileId, mode: "linked", email, userId: info.userId };
    try {
      // The device's password wrap stays; the rest is the keyring this vault just uploaded.
      await store.saveAccount(
        profileId,
        { ...material, userKeyPair: info.userKeyPair },
        info.vaultKeys,
        { profile, recoveryWrap: info.recoveryKeys },
      );
    } catch (e) {
      logError("Linking the local vault failed", e);
      return "failed";
    }
    try {
      // Online from here on: the sync uploads the outbox.
      await session.attach(linkServer);
    } catch (e) {
      // Linked all the same: `offline` until the next sign-in, which uploads it then.
      logError("Attaching the new account's session failed", e);
    }
    await persistSession(profileId);
    return undefined;
  }

  /**
   * End the session of an account that turned out not to be this vault's
   * (best-effort). Its keys sit in memory only for the logout request: a
   * `local` profile has no session of its own, and the mode stays `local`, so
   * no sync ever runs with it.
   */
  async function endForeignSession(params: LinkAccountMismatchError["session"]) {
    const session = HeldSession.of(params);
    try {
      if (secretsStore.hasServerSession) return;
      try {
        await session.attach((...p) => secretsStore.unlockSession(...p));
        await endServerSession(trpc);
      } catch (e) {
        logError("Ending the other account's session failed", e);
      } finally {
        secretsStore.detachServer();
      }
    } finally {
      session.release();
    }
  }

  /** Hide a previous attempt's error, e.g. when the form opens again. */
  const clearLinkError = useCallback(() => setLinkError(undefined), []);

  return { linkAccount, linkError, clearLinkError, linking };
}

/** The unlocked local profile to link, with its key material. */
function linkTarget(
  active: ActiveProfile | null,
): { active: ActiveProfile; material: AccountKeyMaterial } | LinkAccountError {
  const material = active?.accountKeyMaterial;
  if (!secretsStore.isVaultUnlocked || active?.profile?.mode !== "local" || !material)
    return "failed";
  return active.entry.demo ? "demo" : { active, material };
}

function linkFailure(e: unknown): LinkAccountError {
  if (e instanceof LoginThrottledError) return "throttled";
  // Before its parent class, which says the server refused.
  if (e instanceof RegistrationUnconfirmedError) return "registration_unconfirmed";
  if (e instanceof RegistrationStartFailedError || e instanceof RegistrationFinishFailedError)
    return "registration_failed";
  if (e instanceof LinkRejectedError || e instanceof LinkAccountMismatchError) return "rejected";
  logError("Creating the online account failed", e);
  return "unreachable";
}
