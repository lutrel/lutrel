import { generateSecretKey, type SecretKey, wipe } from "@repo/crypto";
import { useEffect, useRef, useState } from "react";
import { useCreateLocalVault } from "./use-create-local-vault";
import { useLinkAccount } from "./use-link-account";

/** A recovery key to show once; hand it back to `recoveryKeySaved` afterwards. */
export type NewRecoveryKey = {
  recoveryKey: Uint8Array;
  /** The account it is for, when one is to be created. */
  email?: string;
  /** The account's secret key, in the kit with the recovery key (ADR 0008 D6). Not wiped by the dialog. */
  secretKey?: SecretKey;
  /** The account to link the open vault to, only once the key is saved (ADR 0008 rule 2). */
  link?: { email: string; password: string; invite?: string };
  /** The vault is stored and opens once the key is saved, not before. */
  unlockOnSave?: boolean;
};

/**
 * Create a vault, optionally with an account to sync it. It is always created
 * on this device first (ADR 0001 D2) and then linked (D9): a failed server step
 * leaves a working local vault, and the recovery key stays valid either way.
 *
 * `onOpening` runs right before the vault unlocks ahead of its recovery key
 * (linking needs it open), e.g. to keep the screen from leaving.
 */
export function useCreateVault({ onOpening }: { onOpening?: () => void } = {}) {
  const { createLocalVault, finishLocalVault, createError } = useCreateLocalVault();
  const {
    linkAccount,
    linkError,
    clearLinkError,
    kit,
    onKitSaved,
    pendingLink,
    pendingNewKit,
    replacedKit,
  } = useLinkAccount();
  const [created, setCreated] = useState(false);
  const [opened, setOpened] = useState(false);
  const [keyPending, setKeyPending] = useState(false);
  const recoveryKey = useRef<Uint8Array>(undefined);
  // In the kit saved with the vault's recovery key: a retry links with it, no second kit.
  const savedSecretKey = useRef<SecretKey>(undefined);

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

  /** Resolves whether the vault is open; one that was created but didn't open never is. */
  async function open(password: string, name: string): Promise<NewRecoveryKey | boolean> {
    if (opened) return true;
    if (created) return false;
    const key = await generate(password, name);
    if (!key) return false;
    onOpening?.();
    const outcome = await finishLocalVault();
    if (outcome === "unsaved") return false;
    setCreated(true);
    setKeyPending(true);
    if (outcome === "opened") {
      setOpened(true);
      return true;
    }
    // Created but not opened: the key is still the only way back in.
    return { recoveryKey: key };
  }

  /** A vault on this device only (or the one already open, when linking failed). */
  async function keepLocal(password: string, name: string): Promise<NewRecoveryKey | undefined> {
    if (opened) return recoveryKey.current && { recoveryKey: recoveryKey.current };
    if (created) return;
    const key = await generate(password, name);
    return key && { recoveryKey: key, unlockOnSave: true };
  }

  /**
   * The key is shown before the account is created; with it saved, this links at once and resolves
   * "linked". `undefined`: nothing to show, `linkError` / `createError` say why. `withSecretKey`
   * puts a secret key in that kit (ADR 0008 D6); after it, a new one comes with a kit of its own.
   */
  async function createAccount(
    password: string,
    name: string,
    email: string,
    invite?: string,
    withSecretKey = false,
  ): Promise<NewRecoveryKey | "linked" | undefined> {
    const isOpen = await open(password, name);
    if (isOpen !== true) return isOpen || undefined;
    const key = recoveryKey.current;
    if (key) {
      if (savedSecretKey.current) wipe(savedSecretKey.current);
      savedSecretKey.current = withSecretKey ? generateSecretKey() : undefined;
      const secretKey = savedSecretKey.current;
      return { recoveryKey: key, email, secretKey, link: { email, password, invite } };
    }
    const secretKey = withSecretKey ? (savedSecretKey.current ?? "new") : undefined;
    return (await linkAccount(email, password, invite, secretKey)) ? "linked" : undefined;
  }

  /**
   * After the key was shown (the dialog wipes it): links the account, or stores and opens a local
   * only vault. Resolves false when that vault wasn't stored, or linking failed (open and local).
   */
  async function recoveryKeySaved({ link, unlockOnSave }: NewRecoveryKey): Promise<boolean> {
    recoveryKey.current = undefined;
    setKeyPending(false);
    if (link)
      return await linkAccount(link.email, link.password, link.invite, savedSecretKey.current);
    if (!unlockOnSave) return true;
    const saved = (await finishLocalVault()) !== "unsaved";
    if (saved) setCreated(true);
    return saved;
  }

  return {
    keepLocal,
    createAccount,
    recoveryKeySaved,
    /** Created: its password can no longer change. */
    created,
    /** Open, with its key saved: only linking can still be left to do. */
    keySaved: opened && !keyPending,
    /** A recovery key not shown and saved yet. */
    keyPending,
    createError,
    linkError,
    clearLinkError,
    /** A link's own kit (a secret key chosen after the vault's kit was saved), `useLinkAccount`. */
    linkKit: kit,
    onLinkKitSaved: onKitSaved,
    /** A pending link decides the secret key: no choice to offer. */
    pendingLink,
    /** The pending link holds a new recovery key, `useLinkAccount`. */
    pendingNewKit,
    /** Linked with a new recovery key: the earlier kit is void, `useLinkAccount`. */
    replacedKit,
  };
}
