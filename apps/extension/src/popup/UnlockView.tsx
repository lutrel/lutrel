import {
  parseSetupCode,
  type SecretKeyChoice,
  secretKeyInputError,
  secretKeyView,
  shownSecretKey,
  signInRefusedDetail,
} from "@repo/client";
import { normalizeEmail } from "@repo/crypto";
import { Button } from "@repo/ui/components/Button";
import { Field, FieldError, FieldLabel } from "@repo/ui/components/Field";
import { Input } from "@repo/ui/components/Input";
import { SecretKeyField } from "@repo/ui/components/SecretKeyField";
import { PaletteIcon } from "lucide-react";
import { type FormEvent, useEffect, useId, useState } from "react";
import type { PopupReply, PopupRequest, ProfileSummary, SignInError } from "../shared/protocol";
import { BiometricUnlockButton } from "./BiometricView";
import { DesktopUnlockButton } from "./DesktopView";
import { IconButton } from "./IconButton";
import type { Send } from "./Popup";
import { ProfileLine } from "./ProfileLine";
import { relyingParty } from "./relying-party";
import { asksForCode, SIGN_IN_ERRORS } from "./sign-in-errors";

function TextField(props: {
  label: string;
  type?: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete?: string;
  autoFocus?: boolean;
  required?: boolean;
}) {
  const id = useId();
  return (
    <Field>
      <FieldLabel htmlFor={id}>{props.label}</FieldLabel>
      <Input
        id={id}
        type={props.type ?? "text"}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
        autoComplete={props.autoComplete}
        autoFocus={props.autoFocus}
        required={props.required ?? true}
      />
    </Field>
  );
}

/** The profile's unlocks without the password: Touch ID and the desktop app, where offered. */
function QuickUnlocks({
  profileId,
  send,
  code,
  biometric,
  desktop,
  onSecondFactor,
}: {
  profileId: string;
  send: Send;
  code: string;
  biometric?: boolean;
  desktop?: boolean;
  onSecondFactor: (error: SignInError | undefined) => void;
}) {
  return (
    <>
      {biometric && (
        <BiometricUnlockButton
          profileId={profileId}
          send={send}
          secondFactorCode={code.trim() || undefined}
          onSecondFactor={onSecondFactor}
        />
      )}
      {desktop && <DesktopUnlockButton profileId={profileId} send={send} />}
    </>
  );
}

/** An unlock of `profile`, or a sign-in without one; the code only once the account asked. */
function openRequest(
  profile: ProfileSummary | undefined,
  form: { email: string; password: string; code: string; secretKey: string | null | undefined },
): PopupRequest {
  const { email, password, secretKey } = form;
  const secondFactorCode = form.code.trim() || undefined;
  return profile
    ? { type: "unlock", profileId: profile.profileId, password, secondFactorCode }
    : { type: "signIn", email, password, secretKey, secondFactorCode };
}

/** The sign-in's secret key field; `profiles` are asked whether the email's one stores a key. */
function useSecretKeyEntry(profiles: readonly ProfileSummary[], email: string, send: Send) {
  const address = normalizeEmail(email);
  const profileId = profiles.find((p) => p.mode === "linked" && p.email === address)?.profileId;
  const [input, setInput] = useState("");
  const [picked, setPicked] = useState<{ address: string; choice: SecretKeyChoice }>();
  const [read, setRead] = useState<{ profileId: string; stored: boolean }>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!profileId) return;
    void send({ type: "secretKeyStored", profileId }).then((reply) =>
      setRead({ profileId, stored: reply?.secretKeyStored === true }),
    );
  }, [profileId, send]);

  const known = read?.profileId === profileId ? read?.stored : undefined;
  const stored = profileId ? known : false;
  const choice = picked?.address === address ? picked.choice : undefined;
  const view = secretKeyView(stored === true, choice, input);

  return {
    field: {
      view,
      hasStored: stored === true,
      value: input,
      error,
      onChange: (value: string) => {
        setInput(value);
        setError(undefined);
      },
      onChoose: (next: SecretKeyChoice) => {
        if (next !== "type") setInput("");
        setError(undefined);
        setPicked({ address, choice: next });
      },
    },
    /** A setup code's key, typed for its email whatever that profile stores. */
    fill: (value: string, forEmail: string) => {
      setInput(value);
      setError(undefined);
      setPicked({ address: normalizeEmail(forEmail), choice: "type" });
    },
    sent: () => shownSecretKey(view, input, stored),
    /** False for a typed key that can't be one: nothing is sent then. */
    check: () => {
      const problem = secretKeyInputError(input);
      setError(problem);
      return !problem;
    },
  };
}

/** The popup's text for a failed unlock or sign-in; a sign-in never says which part was wrong. */
function errorText(error: SignInError, signIn: boolean, sentNoKey: boolean) {
  return signIn && (error === "credentials" || error === "failed")
    ? signInRefusedDetail(sentNoKey)
    : SIGN_IN_ERRORS[error];
}

/** One form for an unlock or a sign-in; asks for the two-factor code once the account wants one. */
function OpenForm({
  profile,
  send,
  autoFocus,
  biometric,
  desktop,
  profiles = [],
}: {
  profile?: ProfileSummary;
  /** The device's profiles, for a sign-in to one of their accounts. */
  profiles?: readonly ProfileSummary[];
  send: Send;
  autoFocus: boolean;
  /** The profile has a Touch ID unlock. */
  biometric?: boolean;
  /** Offer the unlock through the desktop app (the active profile). */
  desktop?: boolean;
}) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [ownError, setOwnError] = useState<SignInError>();
  const [sentNoKey, setSentNoKey] = useState(false);
  const secretKey = useSecretKeyEntry(profiles, email, send);

  function settle(error: SignInError | undefined) {
    setOwnError(error);
    if (error === "second_factor_invalid") setCode("");
  }

  /** A setup code pasted into either field fills both (ADR 0008 D5). */
  function paste(value: string, set: (value: string) => void) {
    const setupCode = parseSetupCode(value);
    if (!setupCode) return set(value);
    setEmail(setupCode.email);
    secretKey.fill(setupCode.secretKey, setupCode.email);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!profile && !secretKey.check()) return setOwnError(undefined);
    setBusy(true);
    const sent = secretKey.sent();
    setSentNoKey(sent === null);
    const reply = await send(openRequest(profile, { email, password, code, secretKey: sent }));
    setBusy(false);
    settle(reply?.error);
  }

  return (
    <form
      onSubmit={(event) => void submit(event)}
      aria-busy={busy}
      className="flex flex-col gap-3 rounded-xl border p-3"
    >
      {profile ? (
        <ProfileLine profile={profile} send={send} className="font-semibold" />
      ) : (
        <TextField
          label="Email"
          type="email"
          value={email}
          onChange={(value) => paste(value, setEmail)}
          autoComplete="email"
        />
      )}
      <TextField
        label="Password"
        type="password"
        value={password}
        onChange={setPassword}
        autoComplete="current-password"
        autoFocus={autoFocus}
      />
      {!profile && (
        <SecretKeyField
          {...secretKey.field}
          onChange={(value) => paste(value, secretKey.field.onChange)}
        />
      )}
      {asksForCode(ownError) && (
        <TextField
          label="Two-factor code"
          value={code}
          onChange={setCode}
          autoComplete="one-time-code"
          autoFocus
        />
      )}
      {ownError && (
        <FieldError variant="box">{errorText(ownError, !profile, sentNoKey)}</FieldError>
      )}
      <Button type="submit" disabled={busy}>
        {profile ? "Unlock" : "Sign in"}
      </Button>
      {profile && (
        <QuickUnlocks
          profileId={profile.profileId}
          send={send}
          code={code}
          biometric={biometric}
          desktop={desktop}
          onSecondFactor={settle}
        />
      )}
    </form>
  );
}

export function UnlockView({
  reply,
  send,
  onAppearance,
  touchIdBlocked = false,
  removeFailed,
}: {
  reply: PopupReply;
  send: Send;
  onAppearance: () => void;
  /** The web app's code differs from its release: no Touch ID button (its rpId is that host). */
  touchIdBlocked?: boolean;
  /** The last removal of a profile from this device failed. */
  removeFailed: boolean;
}) {
  const { profiles, activeProfileId } = reply.status;
  const [askedToSignIn, setAskedToSignIn] = useState(false);
  const signingIn = askedToSignIn || profiles.length === 0;
  const ordered = [...profiles].sort(
    (a, b) => Number(b.profileId === activeProfileId) - Number(a.profileId === activeProfileId),
  );

  return (
    <main className="flex flex-col gap-3 p-3">
      <header className="flex items-center justify-between gap-2">
        <h1 className="font-bold font-display text-xl">Lutrel</h1>
        <IconButton label="Appearance" icon={<PaletteIcon />} onClick={onAppearance} />
      </header>
      {removeFailed && (
        <FieldError variant="box">
          The vault couldn't be removed from this device. Try again.
        </FieldError>
      )}
      {ordered.map((profile, index) => (
        <OpenForm
          key={profile.profileId}
          profile={profile}
          send={send}
          autoFocus={index === 0 && !signingIn}
          biometric={
            reply.status.biometric &&
            profile.profileId === activeProfileId &&
            relyingParty() !== null &&
            !touchIdBlocked
          }
          desktop={profile.profileId === activeProfileId}
        />
      ))}
      {signingIn ? (
        <OpenForm send={send} profiles={profiles} autoFocus={profiles.length === 0} />
      ) : (
        <Button
          type="button"
          variant="link"
          className="self-start px-0"
          onClick={() => setAskedToSignIn(true)}
        >
          Sign in to another account
        </Button>
      )}
    </main>
  );
}
