/**
 * Marks: two letters on a tile in a hue, so a row in a list shared by
 * several projects and apps says whose it is before it is read. A project
 * has a hue, kept with it; its mark is its own letters on that hue, and
 * each of its apps is the app's letters on the same hue. None of the hues
 * is a signal colour (up, slow, timeout, fail) or the plum, or close
 * enough to one to read as a state or a link beside it: no orange or
 * yellow next to a red dot, no green, no indigo, no crimson.
 */

export const MARK_HUES = [
  "teal",
  "blue",
  "pink",
  "olive",
  "purple",
  "grey",
] as const;
export type MarkHue = (typeof MARK_HUES)[number];

export interface AppMarkData {
  letters: string;
  hue: MarkHue;
}

/**
 * Two letters for a name: the first of its first two words, or the first
 * two of a single word. "widgets.example web" is WW, "Anchor" is AN.
 */
export function markLetters(name: string): string {
  const words = name
    .trim()
    .split(/[\s_/-]+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ""))
    .filter((w) => w !== "");
  if (words.length === 0) return "?";
  const letters =
    words.length === 1
      ? [...words[0]].slice(0, 2).join("")
      : [...words[0]][0] + [...words[1]][0];
  return letters.toUpperCase();
}

/** What each hue paints with (src/app/globals.css); each reads in both themes. */
export const MARK_COLOR: Record<MarkHue, string> = {
  teal: "var(--schema-teal)",
  blue: "var(--schema-blue)",
  pink: "var(--schema-magenta)",
  olive: "var(--mark-olive)",
  purple: "var(--mark-purple)",
  grey: "var(--schema-grey)",
};

/** A mark for a name on a hue. */
export function markOf(name: string, hue: MarkHue): AppMarkData {
  return { letters: markLetters(name), hue };
}

/** The hue for a count: the first for 0, the next for 1, and round again. */
export function hueAt(n: number): MarkHue {
  const i = Number.isFinite(n) ? Math.abs(Math.trunc(n)) : 0;
  return MARK_HUES[i % MARK_HUES.length];
}
