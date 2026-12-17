import { type FormFieldSpec, multilineSummary } from "@repo/client";
import { totpSecretFromUri } from "@repo/crypto";
import type { CustomField, RecordFormValues } from "@repo/schema";
import { ControlledBoxedInput } from "@repo/ui/components/form/ControlledBoxedInput";
import { ControlledBoxedSelect } from "@repo/ui/components/form/ControlledBoxedSelect";
import { ControlledBoxedToggle } from "@repo/ui/components/form/ControlledBoxedToggle";
import { ControlledCodeBlock } from "@repo/ui/components/form/ControlledCodeBlock";
import type { ReactNode } from "react";
import type { Control, UseFormSetValue } from "react-hook-form";
import { GeneratePasswordButton, PasswordField } from "@/features/password-generation";
import { CardExpiryField, CardNumberField } from "./card/CardFields";
import { TotpQrScanButton } from "./login/TotpQrScanButton";

/**
 * One form for every shape: typed loosely by key, validated by the type's own
 * schema. The common fields keep their types for the shared inputs.
 */
export type AnyFormValues = Record<string, unknown> & {
  title: string;
  note?: string;
  password?: string;
  customFields?: CustomField[];
  tags?: string[];
  websites?: { value: string }[];
};

type FieldProps = {
  spec: FormFieldSpec;
  control: Control<AnyFormValues>;
  setValue: UseFormSetValue<AnyFormValues>;
  /** Phone width: a field's `shortLabel` shows in place of its label. */
  compact?: boolean;
  openGenerator?: boolean;
};

const INPUT_TYPES = { email: "email", phone: "tel", numeric: "text", date: "date" } as const;

type CardFormProps = {
  control: Control<RecordFormValues<"card">>;
  setValue: UseFormSetValue<RecordFormValues<"card">>;
  label: string;
};

/** The card's own controls take the card form's types; the form is the same one, typed loosely. */
const cardProps = ({ control, setValue, spec }: FieldProps): CardFormProps => ({
  control: control as unknown as CardFormProps["control"],
  setValue: setValue as unknown as CardFormProps["setValue"],
  label: spec.label,
});

const setFromControl = (setValue: FieldProps["setValue"], name: string, value: string) =>
  setValue(name, value, { shouldDirty: true, shouldValidate: true });

function TextField({ spec, control, setValue, compact }: FieldProps) {
  const name = spec.key;
  return (
    <ControlledBoxedInput
      control={control}
      name={name}
      label={spec.label}
      visibleLabel={compact ? spec.shortLabel : undefined}
      type={spec.input ? INPUT_TYPES[spec.input] : "text"}
      inputMode={spec.input === "numeric" ? "numeric" : undefined}
      placeholder={spec.placeholder}
      autoComplete="off"
      spellCheck={false}
      mono={spec.mono}
      secret={spec.kind === "secret"}
      trailing={
        spec.generator && (
          <GeneratePasswordButton
            size="icon"
            fieldLabel={spec.label}
            onUse={(value) => setFromControl(setValue, name, value)}
          />
        )
      }
    />
  );
}

function TotpSecretField({ spec, control, setValue }: FieldProps) {
  const name = spec.key;
  return (
    <ControlledBoxedInput
      control={control}
      name={name}
      label={spec.label}
      placeholder={spec.placeholder}
      autoComplete="off"
      spellCheck={false}
      mono
      trailing={<TotpQrScanButton onScan={(secret) => setFromControl(setValue, name, secret)} />}
      onPaste={(event) => {
        const secret = totpSecretFromUri(event.clipboardData.getData("text"));
        if (!secret) return;
        event.preventDefault();
        setFromControl(setValue, name, secret);
      }}
    />
  );
}

function MultilineField({ spec, control }: FieldProps) {
  return (
    <ControlledCodeBlock
      control={control}
      name={spec.key}
      label={spec.label}
      secret={spec.kind === "secretMultiline"}
      mask={spec.mask === "blur" ? "blur" : "dots"}
      autoComplete="off"
      spellCheck={false}
      summary={(value, masked) => multilineSummary(spec, value, masked)}
    />
  );
}

const FIELDS: Record<FormFieldSpec["kind"], (props: FieldProps) => ReactNode> = {
  text: TextField,
  secret: TextField,
  totp: TotpSecretField,
  password: ({ spec, control, setValue, openGenerator }) => (
    <PasswordField
      control={control}
      setValue={setValue}
      label={spec.label}
      openGenerator={openGenerator}
    />
  ),
  multiline: MultilineField,
  secretMultiline: MultilineField,
  cardNumber: (props) => <CardNumberField {...cardProps(props)} />,
  cardExpiry: (props) => <CardExpiryField {...cardProps(props)} />,
  select: ({ spec, control }) => (
    <ControlledBoxedSelect
      control={control}
      name={spec.key}
      label={spec.label}
      options={spec.options ?? []}
    />
  ),
  toggle: ({ spec, control }) => (
    <ControlledBoxedToggle
      control={control}
      name={spec.key}
      label={spec.label}
      description={spec.description}
    />
  ),
};

/** One input, by its kind; the card's and the key's need their own controls. */
export default function RecordFormField(props: FieldProps) {
  const Field = FIELDS[props.spec.kind];
  return <Field {...props} />;
}
