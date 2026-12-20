import {
  parseSetupCode,
  type SecretKeyChoice,
  type SetupCode,
  secretKeyInputError,
} from "@repo/client";
import { Field, FieldDescription, FieldLabel, Input } from "@repo/ui-native";
import { MASKED_SECRET_KEY } from "@repo/ui-shared";
import {
  type Control,
  Controller,
  type ControllerRenderProps,
  type FieldPath,
  type FieldValues,
} from "react-hook-form";
import { Pressable, Text, View } from "react-native";
import z from "zod";
import type { SecretKeyFieldState } from "../use-secret-key-field";

export const secretKeySchema = z.string().superRefine((input, ctx) => {
  const message = secretKeyInputError(input);
  if (message) ctx.addIssue({ code: "custom", message });
});

type SecretKeyFieldProps<TFieldValues extends FieldValues> = {
  control: Control<TFieldValues>;
  name: FieldPath<TFieldValues>;
  state: SecretKeyFieldState;
  /** A setup code pasted into the field (ADR 0008 D5); false leaves its text there. */
  onSetupCode: (code: SetupCode) => boolean;
};

/** The optional secret key of a sign-in sheet (ADR 0008 D3, D4), as web's `SecretKeyField`. */
export function SecretKeyField<TFieldValues extends FieldValues>({
  control,
  name,
  state,
  onSetupCode,
}: SecretKeyFieldProps<TFieldValues>) {
  return (
    <Controller
      control={control}
      name={name}
      render={({ field, fieldState }) => (
        <Field>
          <FieldLabel>Secret key</FieldLabel>
          <SecretKeyValue
            field={field}
            error={fieldState.error?.message}
            state={state}
            onChangeText={(text) => {
              const code = parseSetupCode(text);
              if (!code || !onSetupCode(code)) field.onChange(text);
            }}
          />
          <SecretKeyChoices
            state={state}
            onChoose={(next) => {
              // Also a form change: the sheet drops the error of the last attempt.
              field.onChange(next === "type" ? field.value : "");
              state.choose(next);
            }}
          />
        </Field>
      )}
    />
  );
}

function SecretKeyValue<TFieldValues extends FieldValues>({
  field,
  error,
  state: { view, hasStored },
  onChangeText,
}: {
  field: ControllerRenderProps<TFieldValues>;
  error?: string;
  state: SecretKeyFieldState;
  onChangeText: (text: string) => void;
}) {
  if (view === "none") return <FieldDescription>Signing in without a secret key.</FieldDescription>;

  if (view === "stored") {
    return (
      <>
        <Input
          accessibilityLabel="Secret key"
          value={MASKED_SECRET_KEY}
          editable={false}
          inputClassName="font-mono"
        />
        <FieldDescription>Stored secret key</FieldDescription>
      </>
    );
  }

  const value = field.value as string;
  return (
    <>
      <Input
        accessibilityLabel="Secret key"
        value={value}
        onChangeText={onChangeText}
        onBlur={field.onBlur}
        error={error}
        // Picking "type" replaces the masked key.
        autoFocus={hasStored && !value}
        autoCapitalize="characters"
        autoComplete="off"
        autoCorrect={false}
        spellCheck={false}
        inputClassName="font-mono"
      />
      <SecretKeyHint hasStored={hasStored} />
    </>
  );
}

function SecretKeyHint({ hasStored }: { hasStored: boolean }) {
  if (hasStored) return null;
  return <FieldDescription>Optional: only if your account uses one.</FieldDescription>;
}

const CHOICES: Record<SecretKeyChoice, string> = {
  stored: "Use the stored key",
  type: "Type another",
  none: "Sign in without a secret key",
};

function SecretKeyChoices({
  state: { view, hasStored },
  onChoose,
}: {
  state: SecretKeyFieldState;
  onChoose: (next: SecretKeyChoice) => void;
}) {
  if (!hasStored) return null;
  const others = (Object.keys(CHOICES) as SecretKeyChoice[]).filter((choice) => choice !== view);

  return (
    <View className="flex-row flex-wrap gap-x-4 gap-y-2">
      {others.map((choice) => (
        <Pressable
          key={choice}
          accessibilityRole="button"
          hitSlop={8}
          onPress={() => onChoose(choice)}
        >
          <Text className="text-muted-foreground text-xs underline">{CHOICES[choice]}</Text>
        </Pressable>
      ))}
    </View>
  );
}
