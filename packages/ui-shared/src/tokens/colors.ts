/*
 * Colors that JS needs to read directly. The semantic palette (background,
 * primary, …) is NOT here — it lives in ./theme.css as CSS custom properties,
 * so web and mobile share one definition. Read those at runtime with uniwind's
 * useCSSVariable("--color-primary") on native, or var(--color-primary) on web.
 */

export const LEVEL_COLOR = {
  weak: "#f0445a",
  fair: "#ff8a3d",
  strong: "#f5c542",
  "very-strong": "#34d399",
} as const;

/** The hues of the `text-spectrum` gradient; mobile's welcome chips use them too. */
export const FIELD_COLORS = {
  pink: "#ff3d8b",
  amber: "#ffb23f",
  cyan: "#2ec5ff",
  violet: "#7a5cff",
} as const;
