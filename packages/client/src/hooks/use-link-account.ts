import { generateSecretKey, genKey, normalizeEmail, type SecretKey, wipe } from "@repo/crypto";
import type {
  AccountKeyMaterial,
  RecoveryKeySchema,
  SealedPendingLink,
  VaultKit,
} from "@repo/schema";
import { type LocalProfile, secretsStore } from "@repo/store";
import { logError } from "@repo/util";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import {
  opensPasswordWrap,
  PasswordChangeFailedError,
  PasswordChangeUnconfirmedError,
} from "../account/change-password";
import { endUnusedSession } from "../account/end-unused-session";
import { HeldSession } from "../account/held-session";
import {
  LinkAccountMismatchError,
  type LinkedAccount,
  LinkLoginAgainError,
  LinkRejectedError,
  LinkUnconfirmedError,
  type LocalVaultKeyring,
  localVaultKeyring,
  registerLocalVault,
} from "../account/link-local-vault";
import { type LinkKeys, openLinkKeys, openOwnKit, sealLinkKeys } from "../account/pending-link";
import { LoginThrottledError, type SecondFactorPrompt } from "../login";
import { useSecondFactorPrompt } from "../providers/SecondFactorPromptProvider";
import { SessionContext } from "../providers/SessionProvider";
import { type ActiveProfile, useStore } from "../providers/StoreProvider";
import { wrapRecovery } from "../recover";
import {
  RegistrationFinishFailedError,
  RegistrationStartFailedError,
  RegistrationUnconfirmedError,
} from "../register";
import { isSecondFactorUnfinished } from "../second-factor";
import { persistSession } from "../util/persist-session";
import { useTRPCClient } from "../util/trpc";

/**
 * - `wrong_password`: the password doesn't open this vault
 * - `registration_failed`: the server refused the account (e.g. registration
 *   needs an invite) and the login to it too
 * - `registration_unconfirmed`: no answer about the account (e.g. the server couldn't be
 *   reached) and no login to it: it may exist, linking again finishes it
 * - `rejected`: the email belongs to another account
 * - `throttled`: too many login attempts, retry later
 * - `second_factor`: the account exists with two-factor on, and the code prompt was closed (or ran
 *   out); linking again asks again
 * - `unreachable`: the login after the registration didn't get through; the account may
 *   exist, linking again finishes it
 * - `unfinished`: the account exists, but changing its keys for this vault (secret key, recovery
 *   wrap) or logging in again after it failed, got no answer or was stopped by a lock; linking
 *   again finishes it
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
  | "second_factor"
  | "unreachable"
  | "unfinished"
  | "failed";

/** Which key opens what while the account exists but isn't connected. */
const RECOVERY_KEY_UNTIL_CONNECTED =
  "Your recovery key still opens this vault; don't count on it for the account until connecting has finished.";

/** The same while the pending link holds a new recovery key (`pendingNewKit`). */
const NEW_KIT_UNTIL_CONNECTED =
  "Your earlier recovery key still opens this vault; the emergency kit you saved for the account holds once connecting has finished.";

const SECOND_FACTOR_UNFINISHED =
  "The account asks for a two-factor code, and that step didn't finish. Try again to get a new code prompt.";

/** Part of `unfinished`: a retry after a lost reply finds equal wraps and shows no note of its own. */
const UNFINISHED_RECOVERY_NOTE =
  "Once it has, recovery keys for the account from a server recovery or another device no longer work, and other devices signed in to the account have to sign in again.";

export const LINK_ACCOUNT_ERROR_MESSAGES: Record<LinkAccountError, string> = {
  demo: "A demo vault can't be linked to an account.",
  wrong_password: "That isn't this vault's password.",
  registration_failed:
    "The server didn't create the account. Registration may need an invite, or the invite is invalid or for another email.",
  registration_unconfirmed:
    "We couldn't tell whether the account was created. Try again: if it was, that finishes connecting it. Your recovery key still opens this vault; don't count on it for an account until connecting has finished.",
  rejected: "This email belongs to another account. Use another email.",
  throttled: "Too many attempts. Wait a few minutes and try again.",
  second_factor: `${SECOND_FACTOR_UNFINISHED} ${RECOVERY_KEY_UNTIL_CONNECTED}`,
  unreachable: "The server couldn't be reached. Try again; nothing on this device was changed.",
  unfinished: `The account exists, but connecting this vault to it didn't finish. Try again to finish. ${RECOVERY_KEY_UNTIL_CONNECTED} ${UNFINISHED_RECOVERY_NOTE}`,
  failed: "Creating the account failed. Try again.",
};

/** The messages that differ while the pending link holds a new recovery key (`pendingNewKit`). */
const NEW_KIT_ERROR_MESSAGES: Partial<Record<LinkAccountError, string>> = {
  registration_unconfirmed:
    "We couldn't tell whether the account was created. Try again: if it was, that finishes connecting it. Your earlier recovery key opens only this vault; don't count on the emergency kit you saved for the account until connecting has finished.",
  second_factor: `${SECOND_FACTOR_UNFINISHED} ${NEW_KIT_UNTIL_CONNECTED}`,
  unfinished: `The account exists, but connecting this vault to it didn't finish. Try again to finish. ${NEW_KIT_UNTIL_CONNECTED} ${UNFINISHED_RECOVERY_NOTE}`,
};

/** What a failed link says; `newKit`: the hook's `pendingNewKit`. */
export function linkAccountErrorMessage(error: LinkAccountError, newKit: boolean): string {
  return (newKit && NEW_KIT_ERROR_MESSAGES[error]) || LINK_ACCOUNT_ERROR_MESSAGES[error];
}

/**
 * What a failed link says in its form: with a pending link for the entered email (`pendingLink`) it adds which kit holds,
 * unless the message says it already.
 */
export function linkFailureMessage(
  error: LinkAccountError,
  newKit: boolean,
  pendingLink: boolean,
): string {
  const message = linkAccountErrorMessage(error, newKit);
  const saysWhichKitHolds =
    error === "wrong_password" ||
    error === "second_factor" ||
    error === "unfinished" ||
    (error === "registration_unconfirmed" && newKit);
  return pendingLink && !saysWhichKitHolds ? `${message} ${PENDING_LINK_FAILED_NOTE}` : message;
}

/** The secret key option of a link (ADR 0008 D6: preselected, one line on what it protects and costs). */
export const LINK_SECRET_KEY_OPTION = {
  label: "Protect the account with a secret key",
  hint: "Even the server's data can't be used to guess your password. You'll need the key with your password to sign in on a new device.",
};

/** The link form's intro: a secret key comes with a new kit, which voids the earlier one. */
export const LINK_ACCOUNT_INTRO =
  "Your vault keeps its password. With a secret key you get a new emergency kit that replaces the one you saved; without, your recovery key stays the same. Once the account exists, everything in the vault syncs, end-to-end encrypted.";

/** What the kit dialog of a link says before the account is created (ADR 0008 rule 2). */
const LINK_KIT_DESCRIPTION =
  "Save these keys before the account is created. The new recovery key replaces this vault's current one once the account exists, so keep the old one until then. Neither is ever sent to the server.";

function unusedKitNote(email: string): string {
  return `The emergency kit you saved for ${email} isn't for this account.`;
}

/** The vault's own kit, holding for an account whose email isn't the one on it. */
type OutdatedKit = {
  printedEmail: string;
  email: string;
  hasSecretKey: boolean;
  /** Another kit names `printedEmail` too. */
  isFirst?: boolean;
};

export const CROSS_OUT_SECRET_KEY_NOTE = "Its secret key isn't for this account: cross it out.";

function outdatedKitNote({ printedEmail, email, hasSecretKey, isFirst }: OutdatedKit): string {
  const kit = isFirst ? "first emergency kit" : "emergency kit";
  const note = `The ${kit} you saved still names ${printedEmail}. Its recovery key opens this account too: write ${email} on it.`;
  return hasSecretKey ? `${note} ${CROSS_OUT_SECRET_KEY_NOTE}` : note;
}

/** One note per email among the kits that aren't for the account, the vault kit's email first. */
export function unusedKitNotes(emails: string[], printedEmail?: string): string[] {
  const byPrinted = [...new Set(emails)].sort(
    (a, b) => Number(b === printedEmail) - Number(a === printedEmail),
  );
  return byPrinted.map((email) => {
    const several = emails.indexOf(email) !== emails.lastIndexOf(email);
    if (email === printedEmail) {
      return several
        ? `The later emergency kits you saved for ${email} aren't for this account.`
        : `The second emergency kit you saved for ${email} isn't for this account.`;
    }
    return several
      ? `The emergency kits you saved for ${email} aren't for this account.`
      : unusedKitNote(email);
  });
}

/** The vault's own kit under another email, and any kit saved since that isn't for the account. */
export function outdatedVaultKitNotes({
  unusedEmails = [],
  ...own
}: Omit<OutdatedKit, "isFirst"> & { unusedEmails?: string[] }): string {
  const isFirst = unusedEmails.includes(own.printedEmail);
  const unused = unusedKitNotes(unusedEmails, own.printedEmail);
  return [outdatedKitNote({ ...own, isFirst }), ...unused].join(" ");
}

/** What the kit dialog of a link says, with a note per other email a kit was saved for: none is for this account. */
export function linkKitDescription({ otherEmails = [] }: Pick<LinkKit, "otherEmails">): string {
  return [LINK_KIT_DESCRIPTION, ...unusedKitNotes(otherEmails)].join(" ");
}

/** A pending link for the entered email offers no choice: it holds the keys of its saved kit (ADR 0008 D4). */
export const PENDING_LINK_NOTE =
  "This account gets the secret key and recovery key from the emergency kit you saved for it.";

/** A failed link after its kit was saved. */
export const PENDING_LINK_FAILED_NOTE =
  "Your earlier recovery key still opens this vault. The emergency kit you saved for the account holds once the account is created.";

/** Linked with the keys of a new kit. */
export const LINK_REPLACED_KIT_NOTE =
  "Account created. Your earlier emergency kit is void: keep the new one.";

/** A password change revokes every other session and device login (docs/architecture/auth.md). */
const LINK_SIGNED_OUT_NOTE =
  "Any other device signed in to the account was signed out and has to sign in again.";

/** Linked over another recovery wrap (`replacedRecovery`) without a new kit. */
export const LINK_REPLACED_RECOVERY_NOTE = `Account created. This vault's recovery key now opens the account too. Any other recovery key for the account (from a recovery on the server or another device) no longer works. ${LINK_SIGNED_OUT_NOTE}`;

/**
 * How a link uses a secret key (ADR 0008 D4, Linking):
 * - `"new"`: draw a key and a new recovery key; the kit with both (`kit`) is saved first
 * - a key: saved in a kit with the vault's own recovery key already (web "Create a vault")
 */
export type LinkSecretKey = "new" | SecretKey;

/** A link's kit to show and save before its first request; the dialog wipes `recoveryKey`. */
export type LinkKit = {
  recoveryKey: Uint8Array;
  secretKey: SecretKey;
  email: string;
  /** The emails of the kits saved before for other accounts, one per kit. */
  otherEmails?: string[];
};

type HeldKit = {
  profileId: string;
  email: string;
  secretKey: SecretKey;
  recoveryKey: Uint8Array;
  saved: boolean;
  onSaved?: () => void;
};

/**
 * Create an online account from the unlocked local vault (ADR 0001 D9), with
 * the same password and the vault's own keys: nothing is re-encrypted and the
 * recovery key stays valid. The profile becomes `linked` and goes online; its
 * first sync uploads every vault's records with their history (the outbox
 * holds all of it), and an interrupted upload resumes with the next sync.
 *
 * `onSecondFactor` defaults to `SecondFactorPromptProvider`.
 */
export function useLinkAccount(onSecondFactor?: SecondFactorPrompt) {
  const [failure, setFailure] = useState<LinkFailure>();
  const [linking, setLinking] = useState(false);
  const { linkServer } = useContext(SessionContext);
  const store = useStore();
  const trpc = useTRPCClient();
  const prompt = useSecondFactorPrompt(onSecondFactor);
  // An unanswered attempt may have created the account: a later failure can't deny it.
  const unanswered = useRef<string>(undefined);
  const replacedFor = useRef<string>(undefined);
  const changedFor = useRef<string>(undefined);
  const [kit, setKit] = useState<LinkKit | null>(null);
  const { heldKit, discardKit } = useHeldKit();
  const { savedKits, linked, linkedNote, accountNote, linkedKit } = useLinkedNotes();
  const pendingLinkFor = usePendingLinkFor(linking);

  /**
   * `invite`: needed when the server has registration disabled. `secretKey`: see `LinkSecretKey`;
   * a pending link of the profile for the same email wins over it. Resolves whether it worked.
   */
  async function linkAccount(
    email: string,
    password: string,
    invite?: string,
    secretKey?: LinkSecretKey,
  ): Promise<boolean> {
    // Copied before any await: the caller may wipe its buffer meanwhile (e.g. on unmount).
    const wanted = ownKey(secretKey);
    const attempt = { newKit: false };
    setFailure(undefined);
    linked.current = undefined;
    setLinking(true);
    try {
      const error = await link(
        normalizeEmail(email),
        password,
        invite || undefined,
        wanted,
        attempt,
      );
      setFailure(linkFailureOf(error, attempt.newKit));
      return error === undefined;
    } finally {
      wipeOwnKey(wanted);
      setLinking(false);
    }
  }

  async function link(
    email: string,
    password: string,
    invite: string | undefined,
    wanted: LinkSecretKey | undefined,
    attempt: { newKit: boolean },
  ): Promise<LinkAccountError | undefined> {
    const epoch = secretsStore.lockEpoch;
    const checked = await checkedVault(password);
    if (typeof checked === "string") return checked;
    const { active, material, keyring } = checked;

    // Another vault's kits say nothing about this one's account.
    if (savedKits.current.profileId !== active.entry.profileId)
      savedKits.current = { profileId: active.entry.profileId, drawn: [] };
    await rememberOwnKit(active);
    const keys = await linkKeys(active, epoch, email, keyring.recovery, wanted);
    if (keys === "failed") return "failed";
    attempt.newKit = holdsNewKit(keys, keyring.recovery);
    try {
      // Locked during the password check or the kit: there is no key to upload.
      if (secretsStore.lockEpoch !== epoch) return "failed";
      const accountKey = secretsStore.exportAccountKey();
      try {
        return await registerAndAdopt(
          {
            profileId: active.entry.profileId,
            epoch,
            email,
            material,
            creationRecovery: keyring.recovery,
          },
          { password, invite, accountKey },
          { ...keyring, recovery: keys?.recovery ?? keyring.recovery },
          keys,
        );
      } finally {
        wipe(accountKey);
      }
    } finally {
      if (keys) wipe(keys.secretKey);
    }
  }

  /** What the vault's own kit says, if "Create a vault" named an account on it; only a note needs it. */
  async function rememberOwnKit(active: ActiveProfile) {
    try {
      const sealed = await active.vault.getVaultKit();
      if (!sealed || !secretsStore.isVaultUnlocked) return;
      const accountKey = secretsStore.exportAccountKey();
      try {
        savedKits.current.own = openOwnKit(accountKey, sealed);
      } finally {
        wipe(accountKey);
      }
    } catch (e) {
      logError("Reading the vault kit failed", e);
    }
  }

  /** The unlocked local vault with its keyring, once the password opens it (ADR 0001 D9: locally first). */
  async function checkedVault(password: string) {
    const target = linkTarget(store.current());
    if (typeof target === "string") return target;
    const { active, material } = target;
    if (!(await opensPasswordWrap(password, material))) return "wrong_password" as const;
    const keyring = await readKeyring(active, material);
    return keyring ? { active, material, keyring } : ("failed" as const);
  }

  /**
   * The keys the link registers: the pending link's if it is for `email`, else the `wanted` ones,
   * written as a pending link first; `null` without a key. The caller wipes `secretKey`.
   */
  async function linkKeys(
    active: ActiveProfile,
    epoch: number,
    email: string,
    creationRecovery: RecoveryKeySchema,
    wanted: LinkSecretKey | undefined,
  ): Promise<LinkKeys | null | "failed"> {
    const pending = await readPendingLink(active, epoch, creationRecovery);
    if (pending === "failed" || pending?.email === email) return pending;
    if (pending) wipe(pending.secretKey);
    if (wanted === undefined) return null;
    // ADR 0008 rule 2: the kit with both new keys is saved before the first request.
    const source = wanted === "new" ? await savedKit(active, email) : wanted;
    if (secretsStore.lockEpoch !== epoch) return "failed";
    const accountKey = secretsStore.exportAccountKey();
    try {
      return await writePendingLink(active, accountKey, email, creationRecovery, source);
    } finally {
      wipe(accountKey);
    }
  }

  async function registerAndAdopt(
    target: AdoptTarget,
    { password, invite, accountKey }: { password: string; invite?: string; accountKey: Uint8Array },
    keyring: LocalVaultKeyring,
    keys: LinkKeys | null,
  ): Promise<LinkAccountError | undefined> {
    const { email } = target;
    let account: LinkedAccount;
    try {
      account = await registerLocalVault(
        trpc,
        email,
        password,
        keyring,
        accountKey,
        invite,
        keys?.secretKey,
        prompt,
      );
    } catch (e) {
      if (e instanceof LinkAccountMismatchError) await endUnusedSession(trpc, e.session);
      return attemptFailure(email, e);
    }

    // A retry after a failed save finds nothing to change: what an attempt changed is still to be said.
    if (account.replacedRecovery) replacedFor.current = email;
    if (account.changedKeys) changedFor.current = email;
    const replacedRecovery = replacedFor.current === email;
    const changedKeys = changedFor.current === email;
    const session = HeldSession.of(account.session);
    try {
      const error = await adoptAccount(target, account.info, session, keys?.secretKey);
      if (!error) {
        const said = { ...account, replacedRecovery, changedKeys };
        linked.current = linkResult(savedKits.current, keys, target, said);
      }
      return error;
    } finally {
      session.release();
    }
  }

  /** The profile's pending link, opened and its kit remembered; `null` without one. */
  async function readPendingLink(
    active: ActiveProfile,
    epoch: number,
    creationRecovery: RecoveryKeySchema,
  ): Promise<LinkKeys | null | "failed"> {
    try {
      const sealed = await active.vault.getPendingLink();
      if (!sealed) return null;
      if (secretsStore.lockEpoch !== epoch) return "failed";
      const accountKey = secretsStore.exportAccountKey();
      try {
        const keys = openLinkKeys(accountKey, sealed);
        rememberKit(savedKits.current, keys, creationRecovery);
        return keys;
      } finally {
        wipe(accountKey);
      }
    } catch (e) {
      logError("Reading the pending link failed", e);
      return "failed";
    }
  }

  /** Shows a kit with a new secret key and recovery key, and resolves them once it is saved. */
  async function savedKit(active: ActiveProfile, email: string): Promise<HeldKit> {
    const { profileId } = active.entry;
    const held = heldKit.current;
    // Saved for this vault already: a retry whose pending link wasn't written keeps that kit.
    if (held?.saved && held.profileId === profileId && held.email === email) return held;
    discardKit();
    const next: HeldKit = {
      profileId,
      email,
      secretKey: generateSecretKey(),
      recoveryKey: genKey(),
      saved: false,
    };
    heldKit.current = next;
    await new Promise<void>((resolve) => {
      next.onSaved = resolve;
      setKit({
        recoveryKey: next.recoveryKey.slice(),
        secretKey: next.secretKey,
        email,
        otherEmails: otherKitEmails(savedKits.current, email),
      });
    });
    return next;
  }

  /** The user saved the kit (`kit`): the link goes on. */
  const onKitSaved = useCallback(() => {
    setKit(null);
    const held = heldKit.current;
    if (!held) return;
    held.saved = true;
    savedKits.current.drawn.push(held.email);
    held.onSaved?.();
  }, [heldKit, savedKits]);

  /** Writes the link's keys (ADR 0008 D4, Linking 1) and resolves them, a copy the caller wipes. */
  async function writePendingLink(
    active: ActiveProfile,
    accountKey: Uint8Array,
    email: string,
    creationRecovery: RecoveryKeySchema,
    source: HeldKit | SecretKey,
  ): Promise<LinkKeys | "failed"> {
    const drawn = ArrayBuffer.isView(source) ? undefined : (source as HeldKit);
    try {
      const keys: LinkKeys = drawn
        ? {
            email,
            secretKey: drawn.secretKey.slice(),
            recovery: await wrapRecovery(accountKey, drawn.recoveryKey),
          }
        : { email, secretKey: (source as SecretKey).slice(), recovery: creationRecovery };
      try {
        await active.vault.setPendingLink(sealLinkKeys(accountKey, keys));
      } catch (e) {
        wipe(keys.secretKey);
        throw e;
      }
      // The pending link holds them from here on.
      if (drawn) discardKit();
      return keys;
    } catch (e) {
      logError("Writing the pending link failed", e);
      return "failed";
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

  /**
   * Makes the profile the new account's, unless the vault was locked or switched meanwhile. The
   * checked login proved `secretKey`: it is stored with the account (ADR 0008 D4 rule 1, Linking 3).
   */
  async function adoptAccount(
    { profileId, epoch, email, material }: AdoptTarget,
    info: LinkedAccount["info"],
    session: HeldSession,
    secretKey: SecretKey | undefined,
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
        { profile, recoveryWrap: info.recoveryKeys, secretKey },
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

  /** Hide a previous attempt's error, e.g. when the form opens again. */
  const clearLinkError = useCallback(() => setFailure(undefined), []);

  return {
    linkAccount,
    linkError: failure?.error,
    clearLinkError,
    linking,
    /** A kit to show and save (`onKitSaved`) before the link goes on. */
    kit,
    onKitSaved,
    /** The profile has a pending link for this email: linking it uses those keys, so it offers no choice. */
    pendingLinkFor,
    /** The last attempt's pending link holds a new recovery key: the earlier one opens only this vault. */
    pendingNewKit: failure?.newKit === true,
    /** What to say once the last link went through: `accountNote`, and which saved kit holds. */
    linkedNote,
    /** The note about the account alone, for a caller that knows the vault's own kit. */
    accountNote,
    /** The last link's kits, for the same caller. */
    linkedKit,
  };
}

type AdoptTarget = {
  profileId: string;
  epoch: number;
  email: string;
  material: AccountKeyMaterial;
  creationRecovery: RecoveryKeySchema;
};

function sameRecovery(a: RecoveryKeySchema, b: RecoveryKeySchema): boolean {
  return a.recoveryVerifier === b.recoveryVerifier;
}

/** A new kit's note covers a replaced wrap too, not the sign-out. */
function successNote(
  keys: LinkKeys | null,
  creationRecovery: RecoveryKeySchema,
  { replacedRecovery, changedKeys }: LinkedAccount,
): string | undefined {
  if (holdsNewKit(keys, creationRecovery))
    return changedKeys
      ? `${LINK_REPLACED_KIT_NOTE} ${LINK_SIGNED_OUT_NOTE}`
      : LINK_REPLACED_KIT_NOTE;
  if (replacedRecovery) return LINK_REPLACED_RECOVERY_NOTE;
  // Only the secret key was turned on, on an account registered without it.
  return changedKeys ? `Account created. ${LINK_SIGNED_OUT_NOTE}` : undefined;
}

/** The kits saved for a vault's links so far: each new one's email, and the vault's own. */
type SavedKits = { profileId?: string; drawn: string[]; own?: VaultKit };

function otherKitEmails({ own, drawn }: SavedKits, email: string): string[] {
  return [...(own ? [own.email] : []), ...drawn].filter((saved) => saved !== email);
}

function rememberKit(kits: SavedKits, keys: LinkKeys, creationRecovery: RecoveryKeySchema) {
  if (holdsNewKit(keys, creationRecovery)) {
    // A pending link's kit is counted already if it was drawn here.
    if (!kits.drawn.includes(keys.email)) kits.drawn.push(keys.email);
  }
  // The vault's own recovery key is only ever paired with the secret key of its own kit.
  else kits.own = { email: keys.email, hasSecretKey: true };
}

/** `unusedEmails`: one per new kit saved before, the account's email included: it linked without their keys. */
export type LinkedKit = { unusedEmails?: string[]; usedSecretKey: boolean };

type LinkResult = { accountNote?: string; note?: string; kit: LinkedKit };

function linkResult(
  kits: SavedKits,
  keys: LinkKeys | null,
  { email, creationRecovery }: AdoptTarget,
  account: LinkedAccount,
): LinkResult {
  const accountNote = successNote(keys, creationRecovery, account);
  const usedSecretKey = keys !== null;
  // A new kit voids every earlier one, which its note says.
  if (holdsNewKit(keys, creationRecovery))
    return { accountNote, note: accountNote, kit: { usedSecretKey } };
  // A saved kit for the account's own email counts too: its pending link was never written, or was replaced.
  const unusedEmails = [...kits.drawn];
  const kitNote = heldKitNote(email, kits.own, unusedEmails, usedSecretKey);
  const note = kitNote ? `${accountNote ?? "Account created."} ${kitNote}` : accountNote;
  return { accountNote, note, kit: { unusedEmails, usedSecretKey } };
}

/** Which saved kit holds, when the vault's own recovery key opens the account. */
function heldKitNote(
  email: string,
  own: VaultKit | undefined,
  unusedEmails: string[],
  usedSecretKey: boolean,
): string | undefined {
  const crossOut = own !== undefined && own.hasSecretKey && !usedSecretKey;
  if (own && own.email !== email)
    return outdatedVaultKitNotes({
      printedEmail: own.email,
      email,
      hasSecretKey: crossOut,
      unusedEmails,
    });
  const [first, ...more] = unusedKitNotes(unusedEmails, own?.email);
  if (!first) return;
  const note =
    more.length === 0
      ? `${first.slice(0, -1)}: your vault's original emergency kit still holds.`
      : [first, ...more, "Your vault's original emergency kit still holds."].join(" ");
  return crossOut ? `${note} ${CROSS_OUT_SECRET_KEY_NOTE}` : note;
}

function useLinkedNotes() {
  const savedKits = useRef<SavedKits>({ drawn: [] });
  const linked = useRef<LinkResult>(undefined);
  // Refs: read right after the link, before a render.
  const linkedNote = useCallback(() => linked.current?.note, []);
  const accountNote = useCallback(() => linked.current?.accountNote, []);
  const linkedKit = useCallback(() => linked.current?.kit, []);
  return { savedKits, linked, linkedNote, accountNote, linkedKit };
}

/** `newKit`: the attempt's pending link holds a new recovery key. */
type LinkFailure = { error: LinkAccountError; newKit: boolean };

function linkFailureOf(
  error: LinkAccountError | undefined,
  newKit: boolean,
): LinkFailure | undefined {
  return error && { error, newKit };
}

function holdsNewKit(keys: LinkKeys | null, creationRecovery: RecoveryKeySchema): boolean {
  return keys !== null && !sameRecovery(keys.recovery, creationRecovery);
}

function ownKey(key: LinkSecretKey | undefined): LinkSecretKey | undefined {
  return ArrayBuffer.isView(key) ? key.slice() : key;
}

function wipeOwnKey(key: LinkSecretKey | undefined) {
  if (ArrayBuffer.isView(key)) wipe(key);
}

/** The kit drawn for a link, its keys wiped once discarded or on unmount. */
function useHeldKit() {
  const heldKit = useRef<HeldKit>(undefined);
  const discardKit = useCallback(() => {
    const held = heldKit.current;
    if (held) {
      wipe(held.secretKey);
      wipe(held.recoveryKey);
    }
    heldKit.current = undefined;
  }, []);
  useEffect(() => discardKit, [discardKit]);
  return { heldKit, discardKit };
}

/** Whether the active local profile's pending link is for an email; read again after each attempt. */
function usePendingLinkFor(linking: boolean): (email: string) => boolean {
  const store = useStore();
  const active = store.active;
  const vault = active?.profile?.mode === "local" ? active.vault : null;
  const material = active?.accountKeyMaterial;
  const [pending, setPending] = useState<string | null>(null);
  useEffect(() => {
    if (!vault || linking) return;
    let live = true;
    void vault
      .getPendingLink()
      .then((sealed) => live && setPending(sealed && pendingLinkEmail(sealed)))
      .catch((e: unknown) => logError("Reading the pending link failed", e));
    return () => {
      live = false;
    };
  }, [vault, material, linking]);
  const pendingEmail = vault ? pending : null;
  return useCallback((email) => pendingEmail === normalizeEmail(email), [pendingEmail]);
}

/** The email in a sealed pending link; `null` while the vault is locked. */
function pendingLinkEmail(sealed: SealedPendingLink): string | null {
  if (!secretsStore.isVaultUnlocked) return null;
  const accountKey = secretsStore.exportAccountKey();
  try {
    const { email, secretKey } = openLinkKeys(accountKey, sealed);
    wipe(secretKey);
    return email;
  } finally {
    wipe(accountKey);
  }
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

/** A login the server stopped before it could tell whose account it is. */
function stoppedLogin(e: unknown): LinkAccountError | undefined {
  if (e instanceof LoginThrottledError) return "throttled";
  return isSecondFactorUnfinished(e) ? "second_factor" : undefined;
}

/** Thrown once the account exists, by the steps that fit its keys to this vault. */
const UNFINISHED_ERRORS = [
  PasswordChangeFailedError,
  PasswordChangeUnconfirmedError,
  LinkLoginAgainError,
];

function linkFailure(e: unknown): LinkAccountError {
  const stopped = stoppedLogin(e);
  if (stopped) return stopped;
  // Before its parent class, which says the server refused.
  if (e instanceof RegistrationUnconfirmedError || e instanceof LinkUnconfirmedError)
    return "registration_unconfirmed";
  if (e instanceof RegistrationStartFailedError || e instanceof RegistrationFinishFailedError)
    return "registration_failed";
  if (e instanceof LinkRejectedError || e instanceof LinkAccountMismatchError) return "rejected";
  logError("Creating the online account failed", e);
  return UNFINISHED_ERRORS.some((type) => e instanceof type) ? "unfinished" : "unreachable";
}
