import { Button } from "@repo/ui/components/Button";
import { Field, FieldError, FieldLabel } from "@repo/ui/components/Field";
import { Input } from "@repo/ui/components/Input";
import { PaletteIcon } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import type { PopupReply, PopupRequest, ProfileSummary, SignInError } from "../shared/protocol";
import { BiometricUnlockButton } from "./BiometricView";
import { DesktopUnlockButton } from "./DesktopView";
import { IconButton } from "./IconButton";
import type { Send } from "./Popup";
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
  { email, password, code }: { email: string; password: string; code: string },
): PopupRequest {
  const secondFactorCode = code.trim() || undefined;
  return profile
    ? { type: "unlock", profileId: profile.profileId, password, secondFactorCode }
    : { type: "signIn", email, password, secondFactorCode };
}

/** One form for an unlock or a sign-in; asks for the two-factor code once the account wants one. */
function OpenForm({
  profile,
  send,
  autoFocus,
  biometric,
  desktop,
}: {
  profile?: ProfileSummary;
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

  function settle(error: SignInError | undefined) {
    setOwnError(error);
    if (error === "second_factor_invalid") setCode("");
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    const reply = await send(openRequest(profile, { email, password, code }));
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
        <p className="font-semibold">{profile.label}</p>
      ) : (
        <TextField
          label="Email"
          type="email"
          value={email}
          onChange={setEmail}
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
      {asksForCode(ownError) && (
        <TextField
          label="Two-factor code"
          value={code}
          onChange={setCode}
          autoComplete="one-time-code"
          autoFocus
        />
      )}
      {ownError && <FieldError variant="box">{SIGN_IN_ERRORS[ownError]}</FieldError>}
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
}: {
  reply: PopupReply;
  send: Send;
  onAppearance: () => void;
  /** The web app's code differs from its release: no Touch ID button (its rpId is that host). */
  touchIdBlocked?: boolean;
}) {
  const { profiles, activeProfileId } = reply.status;
  const [signingIn, setSigningIn] = useState(profiles.length === 0);
  const ordered = [...profiles].sort(
    (a, b) => Number(b.profileId === activeProfileId) - Number(a.profileId === activeProfileId),
  );

  return (
    <main className="flex flex-col gap-3 p-3">
      <header className="flex items-center justify-between gap-2">
        <h1 className="font-bold font-display text-xl">Lutrel</h1>
        <IconButton label="Appearance" icon={<PaletteIcon />} onClick={onAppearance} />
      </header>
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
        <OpenForm send={send} autoFocus={profiles.length === 0} />
      ) : (
        <Button
          type="button"
          variant="link"
          className="self-start px-0"
          onClick={() => setSigningIn(true)}
        >
          Sign in to another account
        </Button>
      )}
    </main>
  );
}
