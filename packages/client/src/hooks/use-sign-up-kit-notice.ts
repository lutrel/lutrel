import { useContext, useEffect, useRef } from "react";
import { forgetSignUpKit, isSignUpKitUnused } from "../account/sign-up-kit";
import { usePreferences } from "../providers/preferences-context";
import { SessionContext } from "../providers/SessionProvider";
import { useStore } from "../providers/StoreProvider";

export const SIGN_UP_KIT_NOTICE = {
  title: "The kit from your last sign-up isn't for this account",
  detail:
    "The emergency kit you saved when you last tried to sign up with this email, and the keys in it, don't belong to this account. Keep the one that does: the account's first kit, or the last to replace it in a password reset or secret key change that went through.",
};

/**
 * Mounted once in the unlocked tree: tells the user when a sign-in found that the kit of an
 * unconfirmed sign-up isn't the account's. `show` calls `onRead` once dismissed, which forgets it;
 * a notice that was never read comes back with the next unlock.
 */
export function useSignUpKitNotice(show: (onRead: () => void) => void) {
  const { mode } = useContext(SessionContext);
  const { profile } = useStore();
  const preferences = usePreferences();
  const showRef = useRef(show);
  showRef.current = show;
  const shownFor = useRef<string>(undefined);
  const email = profile?.mode === "linked" ? profile.email : undefined;

  // A background sign-in finds it while the vault is open already: read again once online.
  useEffect(() => {
    if (!mode || !email || shownFor.current === email) return;
    if (!isSignUpKitUnused(preferences, email)) return;
    shownFor.current = email;
    showRef.current(() => forgetSignUpKit(preferences, email));
  }, [mode, email, preferences]);
}
