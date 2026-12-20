import { RECOVERY_SECRET_KEY_LOCKED_NOTE, type useRecoverySecretKeyChoice } from "@repo/client";
import { cn, Field, FieldDescription, FieldLabel } from "@repo/ui-native";
import { Check } from "lucide-react-native";
import { Pressable, Text, View } from "react-native";
import { useCSSVariable } from "uniwind";

type SecretKeyChoiceFieldProps = Pick<
  ReturnType<typeof useRecoverySecretKeyChoice>,
  "options" | "choice" | "locked" | "choose"
>;

function ChoiceRow({
  label,
  hint,
  selected,
  locked,
  onPress,
}: {
  label: string;
  hint: string;
  selected: boolean;
  locked: boolean;
  onPress: () => void;
}) {
  const primary = useCSSVariable("--color-primary") as string;

  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected, disabled: locked }}
      disabled={locked}
      onPress={onPress}
      className={cn(
        "flex-row items-center gap-3 rounded-lg border border-border p-3",
        selected && "border-primary",
      )}
    >
      <View className="flex-1 gap-0.5">
        <Text className="font-semibold text-foreground text-sm">{label}</Text>
        <Text className="text-muted-foreground text-xs">{hint}</Text>
      </View>
      {selected && <Check size={18} color={primary} />}
    </Pressable>
  );
}

/** Recovery is a new registration, so it offers registration's secret key step (ADR 0008 D7). */
export function SecretKeyChoiceField({
  options,
  choice,
  locked,
  choose,
}: SecretKeyChoiceFieldProps) {
  return (
    <Field>
      <FieldLabel>Secret key</FieldLabel>
      <View className="gap-2">
        {options.map((option) => (
          <ChoiceRow
            key={option.value}
            label={option.label}
            hint={option.hint}
            selected={option.value === choice}
            locked={locked}
            onPress={() => choose(option.value)}
          />
        ))}
      </View>
      {locked && <FieldDescription>{RECOVERY_SECRET_KEY_LOCKED_NOTE}</FieldDescription>}
    </Field>
  );
}
