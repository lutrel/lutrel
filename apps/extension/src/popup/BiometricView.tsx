import { Button } from "@repo/ui/components/Button";
import { Field, FieldError, FieldLabel } from "@repo/ui/components/Field";
import { Input } from "@repo/ui/components/Input";
import { logError } from "@repo/util";
import { ArrowLeftIcon, FingerprintPatternIcon } from "lucide-react";
import { useId, useState } from "react";
import type { PopupReply, SignInError, VaultStatus } from "../shared/protocol";
import {
  type BiometricAction,
  enrollWithBiometric,
  openPromptWindow,
  promptsInWindow,
  unlockWithBiometric,
} from "./biometric";
import { IconButton } from "./IconButton";
import type { Send } from "./Popup";
import { asksForCode, SIGN_IN_ERRORS } from "./sign-in-errors";

const UNLOCK_FAILED = "Touch ID didn't unlock. Try again or use your password.";
const ENROLL_FAILED = "Touch ID couldn't be set up. Try again.";

function activeLabel(status: VaultStatus) {
  return status.profiles.find((profile) => profile.profileId === status.activeProfileId)?.label;
}

/** One biometric action's outcome; `codeError`: its device login wants a two-factor code. */
async function runAction(
  action: () => Promise<PopupReply | undefined>,
  ok: (reply: PopupReply) => boolean,
): Promise<{ done: boolean; codeError: SignInError | undefined }> {
  try {
    const reply = await action();
    const done = reply !== undefined && !reply.error && ok(reply);
    return { done, codeError: asksForCode(reply?.error) ? reply?.error : undefined };
  } catch (e) {
    logError("Biometric prompt failed", e);
    return { done: false, codeError: undefined };
  }
}

/**
 * Runs one biometric action from a click; `ok` decides whether its reply did it. A device login
 * that wants a two-factor code goes to `onSecondFactor` (the code field), not the error.
 */
function useBiometricRun(
  failed: string,
  onSecondFactor?: (error: SignInError | undefined) => void,
) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function run(
    action: () => Promise<PopupReply | undefined>,
    ok: (reply: PopupReply) => boolean,
  ): Promise<boolean> {
    setBusy(true);
    setError(undefined);
    const { done, codeError } = await runAction(action, ok);
    setBusy(false);
    onSecondFactor?.(codeError);
    if (!done && !codeError) setError(failed);
    return done;
  }
  return { busy, error, run };
}

const unlocked = (reply: PopupReply) => reply.status.unlocked;
const enrolled = (reply: PopupReply) => reply.status.biometric === true;

/**
 * The locked popup's Touch ID unlock of a profile; on Firefox it opens the popout window.
 * `secondFactorCode`: the form's code, for a device login that asks for one.
 */
export function BiometricUnlockButton({
  profileId,
  send,
  secondFactorCode,
  onSecondFactor,
}: {
  profileId: string;
  send: Send;
  secondFactorCode?: string;
  onSecondFactor?: (error: SignInError | undefined) => void;
}) {
  const { busy, error, run } = useBiometricRun(UNLOCK_FAILED, onSecondFactor);
  function unlock() {
    if (promptsInWindow()) {
      void openPromptWindow({ kind: "unlock", profileId });
      return;
    }
    void run(() => unlockWithBiometric(send, profileId, secondFactorCode), unlocked);
  }
  return (
    <>
      <Button type="button" variant="outline" disabled={busy} onClick={unlock}>
        <FingerprintPatternIcon />
        Unlock with Touch ID
      </Button>
      {error && <FieldError variant="box">{error}</FieldError>}
    </>
  );
}

/** Set up or remove the open profile's Touch ID unlock. */
export function BiometricView({
  status,
  send,
  onBack,
}: {
  status: VaultStatus;
  send: Send;
  onBack: () => void;
}) {
  const { busy, error, run } = useBiometricRun(ENROLL_FAILED);
  function enroll() {
    if (promptsInWindow()) {
      void openPromptWindow({ kind: "enroll" });
      return;
    }
    void run(() => enrollWithBiometric(send, activeLabel(status) ?? "Lutrel"), enrolled);
  }
  return (
    <main className="flex flex-col gap-3 p-3">
      <header className="flex items-center gap-2">
        <IconButton label="Back" icon={<ArrowLeftIcon />} onClick={onBack} />
        <h1 className="font-bold font-display text-lg">Touch ID</h1>
      </header>
      {status.biometric ? (
        <>
          <p className="text-sm">
            {status.biometricLogin
              ? "Touch ID unlocks this profile in the extension and signs in to the server."
              : "Touch ID unlocks this profile in the extension. Without a server session until you unlock with your password."}
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={() => void send({ type: "removeBiometric" })}
          >
            Remove Touch ID unlock
          </Button>
        </>
      ) : (
        <>
          <p className="text-sm">Unlock this profile in the extension with Touch ID.</p>
          <Button type="button" disabled={busy} onClick={enroll}>
            Set up Touch ID
          </Button>
        </>
      )}
      {error && <FieldError variant="box">{error}</FieldError>}
    </main>
  );
}

/**
 * The popout window (Firefox): the prompt needs a window that stays open. One click runs it (the
 * permission request and the prompt want a user action); it closes once done.
 */
export function BiometricWindow({
  action,
  status,
  send,
}: {
  action: BiometricAction;
  status: VaultStatus;
  send: Send;
}) {
  const enroll = action.kind === "enroll";
  const codeId = useId();
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<SignInError>();
  const { busy, error, run } = useBiometricRun(enroll ? ENROLL_FAILED : UNLOCK_FAILED, (e) => {
    setCodeError(e);
    if (e === "second_factor_invalid") setCode("");
  });
  async function start() {
    const done = enroll
      ? await run(() => enrollWithBiometric(send, activeLabel(status) ?? "Lutrel"), enrolled)
      : await run(
          () => unlockWithBiometric(send, action.profileId, code.trim() || undefined),
          unlocked,
        );
    if (done) window.close();
  }
  return (
    <main className="flex flex-col gap-3 p-3">
      <h1 className="font-bold font-display text-lg">Lutrel</h1>
      {enroll && !status.unlocked ? (
        <p className="text-sm">Unlock Lutrel first, then set up Touch ID.</p>
      ) : (
        <>
          {codeError && (
            <Field>
              <FieldLabel htmlFor={codeId}>Two-factor code</FieldLabel>
              <Input
                id={codeId}
                value={code}
                onChange={(event) => setCode(event.target.value)}
                autoComplete="one-time-code"
                autoFocus
              />
            </Field>
          )}
          <Button type="button" disabled={busy} onClick={() => void start()}>
            <FingerprintPatternIcon />
            {enroll ? "Set up Touch ID" : "Unlock with Touch ID"}
          </Button>
        </>
      )}
      {codeError && <FieldError variant="box">{SIGN_IN_ERRORS[codeError]}</FieldError>}
      {error && <FieldError variant="box">{error}</FieldError>}
    </main>
  );
}
