import { LINK_SECRET_KEY_OPTION, PENDING_LINK_NOTE } from "@repo/client";
import { cn } from "@repo/ui-native";
import { Check, KeyRound } from "lucide-react-native";
import { Pressable, Text, View } from "react-native";
import { useCSSVariable } from "uniwind";

type SecretKeyOptionProps = {
  checked: boolean;
  onChange: (next: boolean) => void;
  /** A pending link for the entered email decides it already (ADR 0008 D4, Linking): its note replaces the option. */
  pendingLink?: boolean;
  /** Set when the choice is kept from an attempt that may have gone through. */
  lockedNote?: string;
};

function PendingLinkNote() {
  const primary = useCSSVariable("--color-primary") as string;
  return (
    <View className="flex-row items-start gap-3 rounded-lg border border-border p-3">
      <KeyRound size={16} color={primary} />
      <Text className="flex-1 text-foreground text-sm">{PENDING_LINK_NOTE}</Text>
    </View>
  );
}

function CheckBox({ checked }: { checked: boolean }) {
  const checkColor = useCSSVariable("--color-primary-foreground") as string;
  return (
    <View
      className={cn(
        "mt-0.5 h-[22px] w-[22px] items-center justify-center rounded-[6px] border",
        checked ? "border-primary bg-primary" : "border-foreground/20 bg-field",
      )}
    >
      {checked && <Check size={15} color={checkColor} />}
    </View>
  );
}

/** The secret key step of a registration or link (ADR 0008 D6): preselected, one tap to skip. */
export function SecretKeyOption({
  checked,
  onChange,
  pendingLink,
  lockedNote,
}: SecretKeyOptionProps) {
  if (pendingLink) return <PendingLinkNote />;
  const locked = lockedNote !== undefined;
  return (
    <View className="gap-1.5">
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked, disabled: locked }}
        disabled={locked}
        onPress={() => onChange(!checked)}
        className={cn("flex-row items-start gap-3 rounded-lg border border-border p-3", {
          "border-primary": checked,
          "opacity-60": locked,
        })}
      >
        <CheckBox checked={checked} />
        <View className="flex-1 gap-0.5">
          <Text className="font-semibold text-foreground text-sm">
            {LINK_SECRET_KEY_OPTION.label}
          </Text>
          <Text className="text-muted-foreground text-xs">{LINK_SECRET_KEY_OPTION.hint}</Text>
        </View>
      </Pressable>
      <Text className={cn("text-muted-foreground text-xs", { hidden: !locked })}>{lockedNote}</Text>
    </View>
  );
}
