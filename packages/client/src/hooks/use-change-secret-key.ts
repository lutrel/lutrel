import { generateSecretKey, genKey, type SecretKey, wipe } from "@repo/crypto";
import type { AccountKeyMaterial } from "@repo/schema";
import { type LocalProfile, secretsStore } from "@repo/store";
import { logError } from "@repo/util";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import {
  changeAccountSecretKey,
  freshLoginError,
  opensPasswordWrap,
  PasswordChangeFailedError,
  PasswordChangeUnconfirmedError,
  WrongPasswordError,
} from "../account/change-password";
import { chosenSecretKey } from "../account/secret-key";
import type { SecondFactorPrompt } from "../login";
import { SessionContext } from "../providers/SessionProvider";
import { type ActiveProfile, useStore } from "../providers/StoreProvider";
import { useTRPCClient } from "../util/trpc";
import type { ChangePasswordError } from "./use-change-password";
import { type ChangedAccount, useLinkedChange } from "./use-linked-change";
import { useStoredSecretKey } from "./use-stored-secret-key";

/**
 * - `on`, `rotate`: a new secret key and a new recovery key, in a new kit saved first
 * - `off`: no key; the recovery key stays
 */
export type SecretKeyAction = "on" | "rotate" | "off";

/** As a password change's (`ChangePasswordError`): the change is one with the same password. */
export type SecretKeyChangeError = ChangePasswordError;

/** What a failed change says. Refused, nothing changed, so the kit the user holds still does. */
export function secretKeyChangeMessage(
  error: SecretKeyChangeError,
  action: SecretKeyAction,
): string {
  const holds =
    action === "off"
      ? "Nothing changed: your current emergency kit still holds."
      : "Nothing changed: the kit you just saved is void, your current one still holds.";
  switch (error) {
    case "wrong_password":
      return "That's not your password.";
    case "offline":
      return "Changing the secret key needs a connection to the server. Try again once you're online.";
    case "throttled":
      return `Too many attempts. Please wait and try again. ${holds}`;
    case "second_factor":
      return `The two-factor step of the sign-in didn't finish. ${holds}`;
    case "failed":
      return action === "off"
        ? `The secret key couldn't be turned off. ${holds}`
        : `The secret key couldn't be changed. ${holds}`;
    case "unconfirmed":
      return action === "off"
        ? "The server didn't confirm the change. Next time, sign in without a secret key; if that doesn't work, your current emergency kit still holds."
        : "The server didn't confirm the change. Next time, sign in with the kit you just saved; if that doesn't work, your current one still holds.";
  }
}

export const SECRET_KEY_ACTION_COPY: Record<
  SecretKeyAction,
  { title: string; description: string; submit: string; done: string }
> = {
  on: {
    title: "Turn on the secret key?",
    description:
      "You get a new emergency kit with a secret key and a new recovery key. Signing in on a new device then needs the secret key with your password. Your other devices are signed out.",
    submit: "Continue",
    done: "Secret key turned on. Sign in on your other devices with the new emergency kit.",
  },
  rotate: {
    title: "Get a new secret key?",
    description:
      "You get a new emergency kit with a new secret key and a new recovery key, and the old ones stop working. Your other devices are signed out.",
    submit: "Continue",
    done: "New secret key in place. Sign in on your other devices with the new emergency kit.",
  },
  off: {
    title: "Turn off the secret key?",
    description:
      "Signing in on a new device needs only your password again. Your recovery key stays the same. Your other devices are signed out.",
    submit: "Turn off",
    done: "Secret key turned off. Sign in on your other devices with your password alone.",
  },
};

/** The setting's explanation; `enabled` is undefined while the stored key is read. */
export function secretKeySettingsHint(blocked: boolean, enabled: boolean | undefined): string {
  if (blocked) return "Changing the secret key needs a connection to the server.";
  if (enabled === undefined) return "Checking this device…";
  return enabled
    ? "Signing in on a new device needs it with your password. It's in your emergency kit."
    : "Protects your account even if the server's data leaks. Signing in on a new device then needs it with your password.";
}

/** What the kit dialog says before the change commits its keys (ADR 0008 rule 2). */
export const SECRET_KEY_KIT_DESCRIPTION =
  "Save these keys before the change. Once it goes through they replace your current emergency kit: you need the secret key with your password to sign in on a new device, and your other devices are signed out. Neither key is ever sent to the server.";

/** A turn-on's or rotation's kit while it is shown; the dialog wipes `recoveryKey`. */
export type SecretKeyKit = { recoveryKey: Uint8Array; secretKey: SecretKey; email: string };

type HeldKit = {
  secretKey: SecretKey;
  recoveryKey: Uint8Array;
  /** The dialog's copy, wiped here too: a kit dropped unconfirmed never reaches the dialog's wipe. */
  shownRecoveryKey?: Uint8Array;
  /** Settles `saved`: the kit once the user saved it, `undefined` once it is dropped. */
  settle?: (saved: HeldKit | undefined) => void;
};

/**
 * The kit of a turn-on or rotation: a new secret key and recovery key, drawn on the device and
 * shown (`kit`) until `onKitSaved`; `saved` resolves them then (ADR 0008 rule 2). Never reused:
 * a change that didn't go through voids its kit, and one that did spent it.
 */
function useSecretKeyKit() {
  const [kit, setKit] = useState<SecretKeyKit | null>(null);
  const held = useRef<HeldKit>(undefined);
  const mounted = useRef(true);

  const discard = useCallback(() => {
    const kit = held.current;
    for (const key of [kit?.secretKey, kit?.recoveryKey, kit?.shownRecoveryKey]) if (key) wipe(key);
    held.current = undefined;
    kit?.settle?.(undefined);
    setKit(null);
  }, []);
  useEffect(() => {
    // Strict mode runs the cleanup and the effect again on a page that stays.
    mounted.current = true;
    return () => {
      mounted.current = false;
      discard();
    };
  }, [discard]);

  const left = useCallback(() => !mounted.current, []);

  /**
   * Resolves the kit's keys, not the caller's to wipe, once the user saved it; `undefined` when it
   * is dropped unsaved. Not to be called after `left`: nothing would wipe the keys.
   */
  function saved(email: string): Promise<HeldKit | undefined> {
    discard();
    const next: HeldKit = { secretKey: generateSecretKey(), recoveryKey: genKey() };
    held.current = next;
    next.shownRecoveryKey = next.recoveryKey.slice();
    const shown = next.shownRecoveryKey;
    return new Promise((resolve) => {
      next.settle = resolve;
      setKit({ recoveryKey: shown, secretKey: next.secretKey, email });
    });
  }

  const onKitSaved = useCallback(() => {
    setKit(null);
    held.current?.settle?.(held.current);
  }, []);

  return { kit, onKitSaved, saved, discard, left };
}

type Target = {
  active: ActiveProfile;
  profile: Extract<LocalProfile, { mode: "linked" }>;
  material: AccountKeyMaterial;
};

/** The unlocked linked profile a change is for, or why there is none. */
function changeTarget(
  active: ActiveProfile | null,
  blocked: boolean,
): Target | "failed" | "offline" {
  const target = active && unlockedLinked(active);
  if (!target) return "failed";
  return blocked || !secretsStore.hasServerSession ? "offline" : target;
}

function unlockedLinked(active: ActiveProfile): Target | undefined {
  const { profile, accountKeyMaterial: material } = active;
  if (profile?.mode !== "linked" || !material) return undefined;
  return secretsStore.isVaultUnlocked ? { active, profile, material } : undefined;
}

/**
 * Turn the secret key on, rotate it or turn it off (ADR 0008 D6), for the unlocked linked profile
 * while it is online: a password change with the same password, which signs the other devices
 * out. On and rotate show a new kit (`kit`) and wait for `onKitSaved` before the first request.
 * See docs/architecture/auth.md (Secret key in settings). `onSecondFactor` defaults to
 * `SecondFactorPromptProvider`.
 */
export function useChangeSecretKey(onSecondFactor?: SecondFactorPrompt) {
  const [error, setError] = useState<SecretKeyChangeError>();
  const [changing, setChanging] = useState(false);
  const [revision, setRevision] = useState(0);
  const { mode, networkOffline, attachServer } = useContext(SessionContext);
  const store = useStore();
  const trpc = useTRPCClient();
  const linkedChange = useLinkedChange(onSecondFactor);
  const { kit, onKitSaved, saved, discard, left } = useSecretKeyKit();
  const linked = store.profile?.mode === "linked" ? store.profile : undefined;
  /** Whether the profile stores a key (Settings' "On"); undefined while it is read. */
  const enabled = useStoredSecretKey(linked?.email ?? "", revision);
  const blocked = mode !== "online" || networkOffline;

  /** Resolves whether the change went through. */
  async function changeSecretKey(action: SecretKeyAction, password: string): Promise<boolean> {
    setError(undefined);
    setChanging(true);
    try {
      const failure = await change(action, password);
      setError(failure);
      return failure === undefined;
    } finally {
      discard();
      setRevision((r) => r + 1);
      setChanging(false);
    }
  }

  /** The keys the change sets, the caller's to wipe; `undefined` when the kit was dropped unsaved. */
  async function nextKeys(
    action: SecretKeyAction,
    email: string,
  ): Promise<{ newKey: SecretKey | null; recoveryKey?: Uint8Array } | undefined> {
    if (action === "off") return { newKey: null };
    const drawn = await saved(email);
    // Copied at once: leaving the page wipes the kit's keys while the change runs on.
    return drawn && { newKey: drawn.secretKey.slice(), recoveryKey: drawn.recoveryKey.slice() };
  }

  async function change(
    action: SecretKeyAction,
    password: string,
  ): Promise<SecretKeyChangeError | undefined> {
    const epoch = secretsStore.lockEpoch;
    const target = changeTarget(store.current(), blocked);
    if (typeof target === "string") return target;
    // Checked here first: a kit saved for a login that can't work would only confuse.
    if (!(await opensPasswordWrap(password, target.material))) return "wrong_password";

    // Nobody is left to see the result: nothing is sent, turning it off included.
    if (left()) return "failed";

    // Loaded after the kit, so no copy is held while it is open.
    let currentKey: SecretKey | null = null;
    const next = await nextKeys(action, target.profile.email);
    if (!next) return "failed";
    const { newKey, recoveryKey } = next;
    try {
      if (secretsStore.lockEpoch !== epoch) return "failed";
      currentKey = await chosenSecretKey(store, target.active.entry.profileId);
      const account: ChangedAccount = {
        email: target.profile.email,
        currentKey,
        newKey,
      };
      return await changeOnServer(target, account, password, recoveryKey);
    } finally {
      for (const key of [currentKey, newKey, recoveryKey]) if (key) wipe(key);
    }
  }

  async function changeOnServer(
    { active, profile }: Target,
    account: ChangedAccount,
    password: string,
    recoveryKey: Uint8Array | undefined,
  ): Promise<SecretKeyChangeError | undefined> {
    try {
      await changeAccountSecretKey(
        trpc,
        attachServer,
        profile,
        password,
        { currentKey: account.currentKey, newKey: account.newKey, recoveryKey },
        linkedChange.prompt,
        linkedChange.beforeLogin(active),
      );
    } catch (e) {
      return await changeFailed(e, active, account, password);
    }
    // The login after it stores the new key (rule 1), with the key set's recovery wrap.
    await linkedChange.dropRevokedSession(active);
    await linkedChange.dropQuickUnlock(active);
    await linkedChange.reconnect(account, password);
    return undefined;
  }

  async function changeFailed(
    e: unknown,
    active: ActiveProfile,
    account: ChangedAccount,
    password: string,
  ): Promise<SecretKeyChangeError | undefined> {
    if (e instanceof PasswordChangeUnconfirmedError) {
      const result = await linkedChange.confirmChange(active, account, password, password);
      // Unless refused it may have gone through, and no login makes a new password wrap, so
      // `useConnectServer` keeps the quick unlocks the server's device credential no longer backs.
      if (result !== "failed") await linkedChange.dropQuickUnlock(active);
      return result;
    }
    await linkedChange.keepRefusedSession(active);
    // The password opened the device's wrap before the kit, so a refused login means a stale key.
    const loginError = e instanceof WrongPasswordError ? undefined : freshLoginError(e);
    if (loginError) return loginError;
    if (!(e instanceof PasswordChangeFailedError)) logError("Secret key change failed", e);
    return "failed";
  }

  const clearError = useCallback(() => setError(undefined), []);

  return {
    /** Only a linked profile has the setting. */
    available: linked !== undefined,
    enabled,
    changeSecretKey,
    error,
    clearError,
    changing,
    blocked,
    kit,
    onKitSaved,
  };
}
