import { BRAND_GLYPH } from "@repo/ui-shared";
import { Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { useCSSVariable } from "uniwind";

import { cn } from "../../lib/utils";

export type BrandGlyphProps = {
  size?: number;
  color?: string;
};

export function BrandGlyph({ size = 24, color = "#ffffff" }: BrandGlyphProps) {
  return (
    <Svg width={size} height={size} viewBox={BRAND_GLYPH.viewBox}>
      <Path d={BRAND_GLYPH.path} fill={color} />
    </Svg>
  );
}

export type BrandMarkProps = {
  size?: number;
  /** Tile and glyph colors; default the current accent (`primary`, `primary-foreground`). */
  colors?: { tile: string; glyph: string };
};

export function BrandMark({ size = 36, colors }: BrandMarkProps) {
  const [primary, onPrimary] = useCSSVariable([
    "--color-primary",
    "--color-primary-foreground",
  ]) as string[];

  return (
    <View
      className="items-center justify-center"
      style={{
        width: size,
        height: size,
        borderRadius: size * 0.3,
        borderCurve: "continuous",
        backgroundColor: colors?.tile ?? primary,
      }}
    >
      <BrandGlyph size={size * 0.82} color={colors?.glyph ?? onPrimary} />
    </View>
  );
}

export type BrandLockupProps = {
  className?: string;
  size?: number;
};

export function BrandLockup({ className, size = 36 }: BrandLockupProps) {
  return (
    <View className={cn("flex-row items-center gap-3", className)}>
      <BrandMark size={size} />
      <Text className="font-display-bold text-[20px] text-foreground tracking-[-0.4px]">
        Lutrel
      </Text>
    </View>
  );
}
