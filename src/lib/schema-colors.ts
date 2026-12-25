/**
 * The colours an app's levels and categories take, by
 * name, and the CSS each paints with. No imports, so the browser's charts
 * can use it too.
 */

export const SCHEMA_COLORS = [
  "crimson",
  "red",
  "orange",
  "amber",
  "yellow",
  "green",
  "aqua",
  "teal",
  "blue",
  "violet",
  "indigo",
  "magenta",
  "plum",
  "grey",
  "ink",
  "ash",
] as const;
export type SchemaColor = (typeof SCHEMA_COLORS)[number];

/** What a schema colour paints with; each reads in both themes. */
export function colorValue(color: SchemaColor): string {
  switch (color) {
    case "crimson":
      return "var(--schema-crimson)";
    case "red":
      return "var(--fail)";
    case "orange":
      return "var(--schema-orange)";
    case "amber":
      // Its own, not --timeout: the error levels' warning moved to a yellow
      // that red-green colour blind readers tell from error; status pages
      // keep their timeout colour.
      return "var(--schema-amber)";
    case "yellow":
      return "var(--schema-yellow)";
    case "green":
      return "var(--up)";
    case "aqua":
      return "var(--schema-aqua)";
    case "teal":
      return "var(--schema-teal)";
    case "blue":
      return "var(--schema-blue)";
    case "violet":
      return "var(--schema-violet)";
    case "indigo":
      return "var(--slow)";
    case "magenta":
      return "var(--schema-magenta)";
    case "plum":
      return "var(--brand)";
    case "grey":
      return "var(--schema-grey)";
    case "ink":
      // The chart's ink: volume, the info level's default, never a signal.
      return "var(--chart-ink)";
    case "ash":
      // A lighter ink, for debug and trace: volume under info, apart from it.
      return "var(--chart-ink-soft)";
  }
}

/**
 * Categories without a colour of their own take one of these by name, and
 * charts colour other groups in this order. The order is checked for
 * colour-blind and normal-vision separation of neighbours in both themes
 * (the dataviz palette validator); the signal colours that mean up and
 * down elsewhere are left out.
 */
export const CATEGORY_COLORS: readonly SchemaColor[] = [
  "blue",
  "orange",
  "aqua",
  "yellow",
  "magenta",
  "violet",
];

/** "Other" and groups without a colour of their own past the palette. */
// Lighter than the ash that debug and trace take, so "Other" never reads as them.
export const OTHER_COLOR =
  "color-mix(in srgb, var(--chart-ink-soft) 55%, var(--bg-raised))";

/** The colour a chart gives its n-th group that has none of its own. */
export function seriesColor(n: number): string {
  return n < CATEGORY_COLORS.length
    ? colorValue(CATEGORY_COLORS[n])
    : OTHER_COLOR;
}
