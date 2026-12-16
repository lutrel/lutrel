import type { ReactNode } from "react";
import { View } from "react-native";

import { cn } from "../lib/utils";

export type ScreenProps = {
  children: ReactNode;
  className?: string;
};

/** Screen root on the flat ground. */
export function Screen({ children, className }: ScreenProps) {
  return <View className={cn("flex-1 bg-background", className)}>{children}</View>;
}
