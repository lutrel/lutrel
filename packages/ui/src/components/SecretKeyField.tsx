import { Button } from "@repo/ui/components/Button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@repo/ui/components/Field";
import { Input } from "@repo/ui/components/Input";
import { MASKED_SECRET_KEY } from "@repo/ui-shared";
import { type Ref, useId } from "react";

type SecretKeyFieldProps = {
  /** `stored`: the device's key, masked; `type`: the input; `none`: signing in without one. */
  view: "stored" | "type" | "none";
  /** The device stores a key, so the input offers the way back to it. */
  hasStored: boolean;
  onChoose: (view: "stored" | "type" | "none") => void;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  inputRef?: Ref<HTMLInputElement>;
  error?: string;
};

function Choice({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button type="button" variant="link" className="h-auto px-0" onClick={onClick}>
      {label}
    </Button>
  );
}

/** The optional secret key of a sign-in form (ADR 0008 D3, D4). */
export function SecretKeyField(props: SecretKeyFieldProps) {
  const { view, hasStored, onChoose, value, onChange, onBlur, inputRef, error } = props;
  const id = useId();
  // Picking "type" replaces the button that had focus.
  const picked = hasStored && !value;

  return (
    <Field data-invalid={Boolean(error)}>
      <FieldLabel htmlFor={id}>Secret key</FieldLabel>
      {view === "none" ? (
        <FieldDescription id={id}>Signing in without a secret key.</FieldDescription>
      ) : (
        <Input
          id={id}
          ref={inputRef}
          className="font-mono"
          value={view === "stored" ? MASKED_SECRET_KEY : value}
          readOnly={view === "stored"}
          onChange={(event) => onChange(event.target.value)}
          onBlur={onBlur}
          autoFocus={view === "type" && picked}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          aria-invalid={Boolean(error)}
        />
      )}
      {view === "stored" && <FieldDescription>Stored secret key</FieldDescription>}
      {view === "type" && !hasStored && (
        <FieldDescription>
          Optional: only if your account uses one. A setup code works too.
        </FieldDescription>
      )}
      {error && <FieldError>{error}</FieldError>}
      {hasStored && (
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {view !== "stored" && (
            <Choice label="Use the stored key" onClick={() => onChoose("stored")} />
          )}
          {view !== "type" && <Choice label="Type another" onClick={() => onChoose("type")} />}
          {view !== "none" && (
            <Choice label="Sign in without a secret key" onClick={() => onChoose("none")} />
          )}
        </div>
      )}
    </Field>
  );
}
