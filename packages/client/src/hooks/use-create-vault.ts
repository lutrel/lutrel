import { generateSecretKey, normalizeEmail, type SecretKey, wipe } from "@repo/crypto";
import { useEffect, useRef, useState } from "react";
import { useCreateLocalVault } from "./use-create-local-vault";
import {
  CROSS_OUT_SECRET_KEY_NOTE,
  LINK_REPLACED_KIT_NOTE,
  type LinkedKit,
  type LinkKit,
  type LinkSecretKey,
  outdatedKitNote,
  unusedKitNote,
  useLinkAccount,
} from "./use-link-account";

/** A recovery key to show once; hand it back to `recoveryKeySaved` afterwards. */
export type NewRecoveryKey = {
  recoveryKey: Uint8Array;
  /** The account it is for, when one is to be created. */
  email?: string;
  /** The account's secret key, in the kit with the recovery key (ADR 0008 D6). Not wiped by the dialog. */
  secretKey?: SecretKey;
  /** The account to link the open vault to, only once the key is saved (ADR 0008 rule 2). */
  link?: { email: string; password: string; invite?: string };
};

/** The email on the vault's own kit, if the link is for another one. */
function otherEmailOf(
  { email }: Pick<LinkKit, "email">,
  vaultKitEmail: string | undefined,
): string | undefined {
  return vaultKitEmail === normalizeEmail(email) ? undefined : vaultKitEmail;
}

/** What a retry says about the kits saved before it. */
type RetryKits = {
  email: string;
  vaultKitEmail: string | undefined;
  vaultKitHasSecretKey: boolean;
  linked: LinkedKit | undefined;
};

function retryKitNote({ email, vaultKitEmail, ...kits }: RetryKits): string | undefined {
  if (!vaultKitEmail) return;
  const { unusedEmail, usedSecretKey } = kits.linked ?? {};
  const unused =
    unusedEmail && unusedEmail !== vaultKitEmail ? unusedKitNote(unusedEmail) : undefined;
  const crossOut = kits.vaultKitHasSecretKey;
  if (vaultKitEmail !== email) {
    const outdated = outdatedKitNote({
      printedEmail: vaultKitEmail,
      email,
      hasSecretKey: crossOut,
    });
    return joinNotes(outdated, unused);
  }
  if (!unused) return;
  return joinNotes(
    `The first emergency kit you saved, for ${vaultKitEmail}, is the one that holds.`,
    crossOut && !usedSecretKey ? CROSS_OUT_SECRET_KEY_NOTE : undefined,
    unused,
  );
}

function joinNotes(...notes: (string | undefined)[]): string {
  return notes.filter(Boolean).join(" ");
}

/**
 * Create a vault, optionally with an account to sync it. Nothing is written until its recovery key
 * is saved (ADR 0008 rule 2). It is created on this device first (ADR 0001 D2), then linked (D9):
 * a failed server step leaves a working local vault, and the recovery key stays valid either way.
 *
 * `onOpening` runs right before the vault of an account-to-be unlocks (linking needs it open),
 * e.g. to keep the screen from leaving.
 */
export function useCreateVault({ onOpening }: { onOpening?: () => void } = {}) {
  const { createLocalVault, finishLocalVault, createError } = useCreateLocalVault();
  const {
    linkAccount,
    linkError,
    clearLinkError,
    kit,
    onKitSaved,
    pendingLinkFor,
    pendingNewKit,
    accountNote,
    linkedKit,
  } = useLinkAccount();
  const [created, setCreated] = useState(false);
  const [opened, setOpened] = useState(false);
  const [accountSkipped, setAccountSkipped] = useState<{ secretKey: boolean }>();
  const recoveryKey = useRef<Uint8Array>(undefined);
  // In the kit saved with the vault's recovery key: a retry with its email links with it, no second kit.
  const savedSecretKey = useRef<SecretKey>(undefined);
  const [vaultKitEmail, setVaultKitEmail] = useState<string>();
  // A ref: read right after the link, before a render.
  const kitNote = useRef<string>(undefined);

  useEffect(
    () => () => {
      if (recoveryKey.current) wipe(recoveryKey.current);
      if (savedSecretKey.current) wipe(savedSecretKey.current);
    },
    [],
  );

  async function generate(password: string, name: string) {
    const key = await createLocalVault(password, name);
    if (key) recoveryKey.current = key;
    return key;
  }

  /** A vault on this device only; nothing to show once one is stored. */
  async function keepLocal(password: string, name: string): Promise<NewRecoveryKey | undefined> {
    if (created) return;
    const key = await generate(password, name);
    return key && { recoveryKey: key };
  }

  /** The key in the vault's own kit, only for the email on it. */
  function retrySecretKey(email: string): LinkSecretKey {
    const inVaultKit = vaultKitEmail === normalizeEmail(email);
    return (inVaultKit && savedSecretKey.current) || "new";
  }

  /**
   * The key is shown before anything is created. With the vault open already (linking failed), this
   * links at once and resolves "linked". `undefined`: nothing to show, `linkError` / `createError`
   * say why. `withSecretKey` puts a secret key in that kit (ADR 0008 D6); after it, a new one or one
   * for another email comes with a kit of its own.
   */
  async function createAccount(
    password: string,
    name: string,
    email: string,
    invite?: string,
    withSecretKey = false,
  ): Promise<NewRecoveryKey | "linked" | undefined> {
    if (opened) {
      const secretKey = withSecretKey ? retrySecretKey(email) : undefined;
      if (!(await linkAccount(email, password, invite, secretKey))) return;
      kitNote.current = retryKitNote({
        email: normalizeEmail(email),
        vaultKitEmail,
        vaultKitHasSecretKey: savedSecretKey.current !== undefined,
        linked: linkedKit(),
      });
      return "linked";
    }
    // Stored but never opened: there is nothing to link here.
    if (created) return;
    const key = await generate(password, name);
    if (!key) return;
    if (savedSecretKey.current) wipe(savedSecretKey.current);
    savedSecretKey.current = withSecretKey ? generateSecretKey() : undefined;
    const secretKey = savedSecretKey.current;
    setVaultKitEmail(normalizeEmail(email));
    return { recoveryKey: key, email, secretKey, link: { email, password, invite } };
  }

  /**
   * After the key was shown (the dialog wipes it): stores and opens the vault, then links the
   * account if one was asked for. Resolves false when the vault wasn't stored (its key is void),
   * didn't open to be linked, or linking failed (open and local).
   */
  async function recoveryKeySaved({ link, ...kit }: NewRecoveryKey): Promise<boolean> {
    recoveryKey.current = undefined;
    // Copied before any await: leaving meanwhile wipes the held one.
    const secretKey = savedSecretKey.current?.slice();
    try {
      if (link) onOpening?.();
      const outcome = await finishLocalVault();
      if (outcome === "unsaved") return false;
      setCreated(true);
      if (outcome === "opened") setOpened(true);
      if (!link) return true;
      if (outcome !== "opened") {
        setAccountSkipped({ secretKey: kit.secretKey !== undefined });
        return false;
      }
      return await linkAccount(link.email, link.password, link.invite, secretKey);
    } finally {
      if (secretKey) wipe(secretKey);
    }
  }

  /** What to say once the link went through: the account's note, and which saved kit holds. */
  function linkedNote(): string | undefined {
    const note = accountNote();
    // Every earlier kit is void: nothing to say about them.
    if (!kitNote.current || note?.startsWith(LINK_REPLACED_KIT_NOTE)) return note;
    return `${note ?? "Account created."} ${kitNote.current}`;
  }

  return {
    keepLocal,
    createAccount,
    recoveryKeySaved,
    /** Created: its password can no longer change. */
    created,
    /** Open, with its key saved: only linking can still be left to do. */
    keySaved: opened,
    createError,
    /** Stored but not opened, so the account asked for wasn't created; was a secret key in its kit? */
    accountSkipped,
    linkError,
    clearLinkError,
    /** A link's own kit (a secret key chosen after the vault's kit was saved, or another email), `useLinkAccount`. */
    linkKit: kit && { ...kit, otherEmail: kit.otherEmail ?? otherEmailOf(kit, vaultKitEmail) },
    onLinkKitSaved: onKitSaved,
    /** A pending link for this email decides the secret key: no choice to offer. */
    pendingLinkFor,
    /** The pending link holds a new recovery key, `useLinkAccount`. */
    pendingNewKit,
    linkedNote,
  };
}
